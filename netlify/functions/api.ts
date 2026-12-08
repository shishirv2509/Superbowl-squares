import { getStore } from '@netlify/blobs'
import { getDatabase } from '@netlify/database'
import type { Config, Context } from '@netlify/functions'
import { adminLogin, playerByToken, requireAdmin, type AuthEnv } from '../lib/auth'
import { GameError, type GameErrorCode } from '../lib/errors'
import { emptySquares, lockGame } from '../lib/lock'
import { recordDecision, recordFeedScores, setManualScore, type DecisionSubject } from '../lib/scores'
import { espnFeed } from '../lib/scorefeed/espn'
import type { ScoreFeed } from '../lib/scorefeed/types'
import {
  addPlayer, copySeason, createSeason, removePlayer, reissueToken, setPaid, updateSeason,
  type SeasonInput, type SeasonPatch, type Team,
} from '../lib/seasons'
import { claimSquare, releaseSquare } from '../lib/squares'
import { getLogo, listNflTeams, storeLogo, type BlobStore } from '../lib/teams'
import { drawQuestions, saveAnswer, seedPool, setCorrect, swapQuestion, voidQuestion } from '../lib/trivia'
import type { Db, Quarter } from '../lib/tx'
import { adminView, listSeasons, playerView, seasonTeams } from '../lib/views'

export type ApiDeps = {
  db: Db
  env: AuthEnv & Record<string, string | undefined>
  blobs: BlobStore
  fetchFn?: typeof fetch
  feed?: ScoreFeed
}

type Body = Record<string, unknown>
type Ctx = { req: Request; ip: string; params: Record<string, string>; body: Body }
type Handler = (ctx: Ctx) => Promise<Response | unknown>
type Route = { method: string; parts: string[]; handler: Handler }

const STATUS: Record<GameErrorCode, number> = {
  LOCKED: 423, TAKEN: 409, CAP: 409, CONFLICT: 409, INVALID: 400, NOT_FOUND: 404, FORBIDDEN: 403,
}
const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const MAX_LOGIN_FAILURES = 20
const LOGIN_WINDOW_MINUTES = 10
const LOGOUT_COOKIE = 'admin_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0'

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  })
const invalid = (m: string): never => { throw new GameError('INVALID', m) }
const OK = { ok: true }

// ---- input checks (bad input is a 400, never a 500) ----
const posInt = (v: unknown, what: string): number => {
  const n = typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : typeof v === 'number' ? v : NaN
  return Number.isSafeInteger(n) && n > 0 ? n : invalid(`${what} must be a positive integer`)
}
const int = (v: unknown, what: string): number => (Number.isSafeInteger(v) ? (v as number) : invalid(`${what} must be an integer`))
const str = (v: unknown, what: string): string => (typeof v === 'string' ? v : invalid(`${what} must be a string`))
const bool = (v: unknown, what: string): boolean => (typeof v === 'boolean' ? v : invalid(`${what} must be true or false`))
const obj = (v: unknown, what: string): Body => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Body) : invalid(`${what} must be an object`))
const HEX = /^#[0-9a-f]{3}([0-9a-f]{3})?$/i
const TEAM_KEY = /^[A-Z0-9]{1,5}$/

function team(v: unknown, what: string): Team {
  const t = obj(v, what)
  const key = str(t.key, `${what}.key`)
  if (!TEAM_KEY.test(key)) invalid(`${what}.key must be 1-5 upper-case letters or digits`)
  for (const c of ['color', 'color2'] as const) if (!HEX.test(str(t[c], `${what}.${c}`))) invalid(`${what}.${c} must be a hex colour`)
  const logoKey = (t.logoKey ?? null) as string | null
  if (logoKey !== null && logoKey !== `logos/${key}`) invalid(`${what}.logoKey must be null or logos/${key}`)
  return { key, name: str(t.name, `${what}.name`), abbr: str(t.abbr, `${what}.abbr`), color: t.color as string, color2: t.color2 as string, logoKey }
}

const SEASON_FIELDS: { [K in keyof SeasonInput]-?: (v: unknown) => SeasonInput[K] } = {
  name: (v) => str(v, 'name'),
  teamA: (v) => team(v, 'teamA'),
  teamB: (v) => team(v, 'teamB'),
  kickoffAt: (v) => {
    const d = new Date(str(v, 'kickoffAt'))
    return Number.isNaN(d.getTime()) ? invalid('kickoffAt must be an ISO date-time') : d
  },
  squaresPerPlayer: (v) => int(v, 'squaresPerPlayer'),
  buyInCents: (v) => int(v, 'buyInCents'),
  payoutCents: (v) => {
    const p = obj(v, 'payoutCents')
    const out = {} as SeasonInput['payoutCents']
    for (const k of ['Q1', 'Q2', 'Q3', 'FINAL', 'TRIVIA'] as const) {
      const n = int(p[k], `payoutCents.${k}`)
      out[k] = n >= 0 ? n : invalid(`payoutCents.${k} must not be negative`)
    }
    return out
  },
  autolockEnabled: (v) => bool(v, 'autolockEnabled'),
}

function seasonFields(body: Body, partial: true): SeasonPatch
function seasonFields(body: Body, partial: false): SeasonInput
function seasonFields(body: Body, partial: boolean): SeasonPatch {
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(body)) if (!(k in SEASON_FIELDS)) invalid(`Unknown field ${k}`)
  for (const [k, parse] of Object.entries(SEASON_FIELDS)) {
    if (body[k] === undefined) {
      if (!partial && k !== 'autolockEnabled') invalid(`${k} is required`)
      continue
    }
    out[k] = (parse as (v: unknown) => unknown)(body[k])
  }
  if (out.teamA && out.teamB && (out.teamA as Team).key === (out.teamB as Team).key) invalid('teamA and teamB must be different teams')
  return out as SeasonPatch
}

// ---- routing ----
function matchRoute(routes: Route[], method: string, path: string) {
  const segs = path.split('/').filter(Boolean)
  for (const r of routes) {
    if (r.method !== method || r.parts.length !== segs.length) continue
    const params: Record<string, string> = {}
    let ok = true
    for (let i = 0; i < segs.length && ok; i++) {
      const p = r.parts[i]
      if (p.startsWith(':')) {
        try { params[p.slice(1)] = decodeURIComponent(segs[i]) } catch { ok = false }
      } else ok = p === segs[i]
    }
    if (ok) return { route: r, params }
  }
  return null
}

async function readBody(req: Request): Promise<Body> {
  const text = await req.text()
  if (!text.trim()) return {}
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return invalid('Request body is not valid JSON') }
  return obj(parsed, 'Request body')
}

export function createApi(deps: ApiDeps): (req: Request, ip: string) => Promise<Response> {
  const { db, env, blobs } = deps
  const routes: Route[] = []
  const route = (method: string, pattern: string, handler: Handler) =>
    routes.push({ method, parts: pattern.split('/').filter(Boolean), handler })
  const admin = (method: string, pattern: string, handler: Handler) =>
    route(method, pattern, (ctx) => { requireAdmin(ctx.req.headers.get('cookie'), env); return handler(ctx) })
  const player = (method: string, pattern: string, handler: (ctx: Ctx, me: { id: number; seasonId: number }) => Promise<unknown>) =>
    route(method, pattern, async (ctx) => {
      const token = ctx.req.headers.get('x-player-token') ?? ''
      if (!token.trim()) throw new GameError('NOT_FOUND', 'Not on the list')
      return handler(ctx, await playerByToken(db, token, ctx.ip))
    })
  const sid = (c: Ctx) => posInt(c.params.id, 'season id')
  const pid = (c: Ctx) => posInt(c.params.pid, 'player id')
  const qid = (c: Ctx) => posInt(c.params.qid, 'question id')
  const cell = (b: Body) => [str(b.quarter, 'quarter') as Quarter, int(b.row, 'row'), int(b.col, 'col')] as const

  // ---- admin ----
  route('POST', '/api/admin/login', async ({ body, ip }) => {
    const password = str(body.password, 'password')
    // Failures share lookup_failures with player-token misses but under their own key.
    const key = `admin-login:${ip}`
    const misses = async () => Number(((await db.sql`
      select count(*)::int as n from lookup_failures
       where ip = ${key} and at > now() - make_interval(mins => ${LOGIN_WINDOW_MINUTES})`) as { n: number }[])[0].n)
    if ((await misses()) > MAX_LOGIN_FAILURES) throw new GameError('FORBIDDEN', 'Too many attempts')
    const cookie = adminLogin(password, env)
    if (!cookie) {
      await db.sql`insert into lookup_failures (ip) values (${key})`
      throw new GameError('FORBIDDEN', 'Wrong password')
    }
    return json(OK, 200, { 'set-cookie': cookie })
  })
  // Clearing the cookie needs no session: it can only log the caller out.
  route('POST', '/api/admin/logout', async () => json(OK, 200, { 'set-cookie': LOGOUT_COOKIE }))
  admin('GET', '/api/admin/seasons', async () => listSeasons(db))
  admin('POST', '/api/admin/seasons', async ({ body }) => createSeason(db, seasonFields(body, false)))
  admin('POST', '/api/admin/seasons/:id/copy', async (c) => copySeason(db, sid(c), str(c.body.name, 'name')))
  admin('GET', '/api/admin/seasons/:id', async (c) => adminView(db, sid(c)))
  admin('PATCH', '/api/admin/seasons/:id', async (c) => updateSeason(db, sid(c), seasonFields(c.body, true)))
  admin('GET', '/api/admin/teams', async () => listNflTeams(deps.fetchFn ?? fetch))
  admin('POST', '/api/admin/seasons/:id/teams/:side/logo', async (c) => {
    const id = sid(c)
    const side = c.params.side === 'A' || c.params.side === 'B' ? c.params.side : invalid('side must be A or B')
    const url = str(c.body.url, 'url')
    const teams = await seasonTeams(db, id)
    if (teams.locked) throw new GameError('LOCKED', 'Season is locked')
    const t = teams[side]
    const logoKey = await storeLogo(blobs, t.key, url, deps.fetchFn ?? fetch)
    return updateSeason(db, id, { [side === 'A' ? 'teamA' : 'teamB']: { ...t, logoKey } })
  })
  admin('POST', '/api/admin/seasons/:id/players', async (c) => {
    const p = await addPlayer(db, sid(c), str(c.body.name, 'name'))
    return { ...p, link: `/p/${p.token}` }
  })
  admin('DELETE', '/api/admin/seasons/:id/players/:pid', async (c) => { await removePlayer(db, sid(c), pid(c)); return OK })
  admin('POST', '/api/admin/seasons/:id/players/:pid/reissue', async (c) => {
    const { token } = await reissueToken(db, sid(c), pid(c))
    return { token, link: `/p/${token}` }
  })
  admin('POST', '/api/admin/seasons/:id/players/:pid/paid', async (c) => {
    await setPaid(db, sid(c), pid(c), bool(c.body.paid, 'paid'))
    return OK
  })
  admin('POST', '/api/admin/seasons/:id/lock', async (c) => {
    const id = sid(c)
    const confirm = c.body.confirmEmpty === undefined ? false : bool(c.body.confirmEmpty, 'confirmEmpty')
    const empty = await emptySquares(db, id)
    const total = Object.values(empty).reduce((a, b) => a + b, 0)
    if (total > 0 && !confirm) {
      return json({ error: 'CONFLICT', message: `${total} squares are still empty; confirm to lock anyway`, emptySquares: empty }, 409)
    }
    const r = await lockGame(db, id, 'admin')
    return { lockedAt: r.lockedAt.toISOString(), alreadyLocked: r.alreadyLocked }
  })
  admin('POST', '/api/admin/seasons/:id/questions/seed', async (c) => {
    sid(c)
    const year = int(c.body.year, 'year')
    if (year < 2000 || year > 2100) invalid('year out of range')
    await seedPool(db, year)
    return OK
  })
  admin('POST', '/api/admin/seasons/:id/questions/draw', async (c) => { await drawQuestions(db, sid(c)); return OK })
  admin('POST', '/api/admin/seasons/:id/questions/:position/swap', async (c) => {
    const id = sid(c)
    const position = posInt(c.params.position, 'position')
    const source = c.body.poolQuestionId !== undefined
      ? { poolQuestionId: posInt(c.body.poolQuestionId, 'poolQuestionId') }
      : { custom: obj(c.body.custom, 'custom') as never }
    await swapQuestion(db, id, position, source)
    return OK
  })
  admin('PUT', '/api/admin/seasons/:id/questions/:qid/correct', async (c) => {
    await setCorrect(db, sid(c), qid(c), str(c.body.correct, 'correct'))
    return OK
  })
  admin('POST', '/api/admin/seasons/:id/questions/:qid/void', async (c) => { await voidQuestion(db, sid(c), qid(c)); return OK })
  admin('PUT', '/api/admin/seasons/:id/scores/:quarter', async (c) => {
    await setManualScore(db, sid(c), c.params.quarter as Quarter, int(c.body.a, 'a'), int(c.body.b, 'b'))
    return OK
  })
  admin('POST', '/api/admin/seasons/:id/decisions', async (c) => {
    await recordDecision(db, sid(c), str(c.body.quarter, 'quarter') as DecisionSubject, str(c.body.note, 'note'))
    return OK
  })
  admin('POST', '/api/admin/seasons/:id/poll', async (c) => {
    const id = sid(c)
    if (!deps.feed) throw new GameError('NOT_FOUND', 'No score feed configured')
    const { A, B } = await seasonTeams(db, id)
    const snap = await deps.feed.getSnapshot(A.key, B.key)
    return snap ? recordFeedScores(db, id, snap) : { changedQuarters: [] }
  })

  // ---- player ----
  player('GET', '/api/player/view', async (_c, me) => playerView(db, me.id))
  player('POST', '/api/player/claim', async (c, me) => { await claimSquare(db, me.id, ...cell(c.body)); return OK })
  player('POST', '/api/player/release', async (c, me) => { await releaseSquare(db, me.id, ...cell(c.body)); return OK })
  player('POST', '/api/player/answer', async (c, me) => {
    await saveAnswer(db, me.id, posInt(c.body.questionId, 'questionId'), str(c.body.value, 'value'))
    return OK
  })

  // ---- public ----
  route('GET', '/api/logo/:abbr', async (c) => {
    const abbr = c.params.abbr
    if (!TEAM_KEY.test(abbr)) throw new GameError('NOT_FOUND', 'No such logo')
    const logo = await getLogo(blobs, `logos/${abbr}`)
    if (!logo) throw new GameError('NOT_FOUND', 'No such logo')
    return new Response(logo.bytes as BodyInit, {
      headers: {
        'content-type': logo.contentType,
        'x-content-type-options': 'nosniff',
        'content-security-policy': 'sandbox',
        'cache-control': 'public, max-age=86400',
      },
    })
  })

  return async (req: Request, ip: string): Promise<Response> => {
    try {
      // Routed by the request URL's pathname. On Netlify the function is mounted at config.path
      // ('/api/*', no netlify.toml rewrite), so req.url is the public '/api/...' URL. A
      // '/.netlify/functions/api/...' pathname is still mapped to '/api/...' in case it is ever reached that way.
      const path = new URL(req.url).pathname.replace(/^\/\.netlify\/functions\/api(?=\/|$)/, '/api')
      const method = req.method.toUpperCase()
      const hit = matchRoute(routes, method, path)
      if (!hit) throw new GameError('NOT_FOUND', 'No such route')
      let body: Body = {}
      if (WRITE.has(method)) {
        const type = (req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
        if (type !== 'application/json') invalid('Content-Type must be application/json')
        body = await readBody(req)
      }
      const out = await hit.route.handler({ req, ip, params: hit.params, body })
      return out instanceof Response ? out : json(out)
    } catch (err) {
      if (err instanceof GameError) return json({ error: err.code, message: err.message }, STATUS[err.code] ?? 500)
      // Message and code only: a raw pg error object can carry query text and parameters.
      const e = err as { message?: unknown; code?: unknown }
      console.error('api: unhandled error', String(e?.message ?? err), e?.code === undefined ? undefined : String(e.code))
      return json({ error: 'INTERNAL' }, 500)
    }
  }
}

export const config: Config = { path: '/api/*' }

let api: ((req: Request, ip: string) => Promise<Response>) | undefined

export default async function handler(req: Request, ctx: Context): Promise<Response> {
  api ??= createApi({
    db: getDatabase(),
    env: process.env as ApiDeps['env'],
    blobs: getStore('logos'),
    feed: espnFeed(),
  })
  // ctx.ip is normally set; the platform header avoids lumping every unknown caller into one bucket.
  return api(req, ctx.ip || req.headers.get('x-nf-client-connection-ip') || 'unknown')
}
