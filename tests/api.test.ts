import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { makeTestDb } from './helpers/testdb'
import { createApi } from '../netlify/functions/api'
import type { BlobStore } from '../netlify/lib/teams'
import type { ScoreFeed } from '../netlify/lib/scorefeed/types'
import type { Db } from '../netlify/lib/tx'

let t: Awaited<ReturnType<typeof makeTestDb>>
const env = { ADMIN_PASSWORD: 'correct horse', SESSION_SECRET: 's'.repeat(32) }

function memStore(): BlobStore & { m: Map<string, { data: ArrayBuffer; metadata: Record<string, unknown> }> } {
  const m = new Map<string, { data: ArrayBuffer; metadata: Record<string, unknown> }>()
  return {
    m,
    async set(key, data, opts) { m.set(key, { data: data.slice(0), metadata: opts?.metadata ?? {} }) },
    async getWithMetadata(key) { return m.get(key) ?? null },
  }
}

type Opts = { body?: unknown; raw?: string; cookie?: string; token?: string; contentType?: string | null; ip?: string }
function client(api: ReturnType<typeof createApi>) {
  return async (method: string, path: string, o: Opts = {}) => {
    const headers: Record<string, string> = {}
    const body = o.raw ?? (o.body === undefined ? (method === 'GET' ? undefined : '') : JSON.stringify(o.body))
    if (method !== 'GET' && o.contentType !== null) headers['content-type'] = o.contentType ?? 'application/json'
    if (o.cookie) headers.cookie = o.cookie
    if (o.token) headers['x-player-token'] = o.token
    const res = await api(new Request(`https://x.test${path}`, { method, headers, body }), o.ip ?? '10.0.0.1')
    const text = await res.text()
    let json: any = null
    try { json = JSON.parse(text) } catch { /* not json */ }
    return { status: res.status, headers: res.headers, json, text }
  }
}

const team = (k: string, name: string) => ({ key: k, name, abbr: k, color: '#002a5c', color2: '#69be28', logoKey: null })
const seasonBody = (name = 'SB 2027') => ({
  name, teamA: team('SEA', 'Seahawks'), teamB: { ...team('NE', 'Patriots'), color: '#c60c30' },
  kickoffAt: '2027-02-14T23:30:00Z', squaresPerPlayer: 5, buyInCents: 2000,
  payoutCents: { Q1: 1000, Q2: 2000, Q3: 1000, FINAL: 4000, TRIVIA: 2000 },
})

let blobs: ReturnType<typeof memStore>
let call: ReturnType<typeof client>
let cookie: string
// Halftime: Q1 and Q2 are both complete in this snapshot.
const feed: ScoreFeed = { getSnapshot: async () => ({ status: 'in', period: 2, periodEnded: true, periods: [{ a: 7, b: 3 }, { a: 0, b: 7 }] }) }
const logoFetch = (async () => new Response(new Uint8Array([9, 8, 7]), { headers: { 'content-type': 'image/png' } })) as unknown as typeof fetch

async function newSeason() {
  const r = await call('POST', '/api/admin/seasons', { cookie, body: seasonBody() })
  expect(r.status).toBe(200)
  return r.json.id as number
}
async function newPlayer(seasonId: number, name: string) {
  const r = await call('POST', `/api/admin/seasons/${seasonId}/players`, { cookie, body: { name } })
  expect(r.status).toBe(200)
  return r.json as { id: number; token: string; link: string }
}

beforeAll(async () => {
  t = await makeTestDb()
  blobs = memStore()
  call = client(createApi({ db: t.db, env, blobs, fetchFn: logoFetch, feed }))
  const r = await call('POST', '/api/admin/login', { body: { password: 'correct horse' } })
  expect(r.status).toBe(200)
  cookie = r.headers.get('set-cookie')!.split(';')[0]
})
afterAll(async () => { await t.stop() })

describe('admin auth', () => {
  it('rejects a wrong password and every admin route without the cookie', async () => {
    expect((await call('POST', '/api/admin/login', { body: { password: 'nope' } })).status).toBe(403)
    const id = await newSeason()
    const r = await call('GET', `/api/admin/seasons/${id}`)
    expect(r.status).toBe(403)
    expect(r.json).toEqual({ error: 'FORBIDDEN', message: expect.any(String) })
    expect((await call('GET', '/api/admin/seasons', { cookie: 'admin_session=1.bad' })).status).toBe(403)
    expect((await call('POST', `/api/admin/seasons/${id}/players`, { body: { name: 'Eve' } })).status).toBe(403)
  })
  it('logout clears the cookie, with or without a valid session', async () => {
    for (const o of [{ cookie }, {}]) {
      const r = await call('POST', '/api/admin/logout', o)
      expect(r.status).toBe(200)
      expect(r.headers.get('set-cookie')).toMatch(/^admin_session=;.*Max-Age=0/)
    }
  })
  it('blocks login from an IP after more than 20 failures in the window, per IP', async () => {
    const login = (password: string, ip: string) => call('POST', '/api/admin/login', { body: { password }, ip })
    for (let i = 0; i < 20; i++) expect((await login('wrong', '10.9.9.1')).status).toBe(403)
    const ok = await login('correct horse', '10.9.9.1') // 20 failures: still under the limit
    expect(ok.status).toBe(200)
    expect(ok.headers.get('set-cookie')).toMatch(/^admin_session=/)
    expect((await login('wrong', '10.9.9.1')).status).toBe(403) // 21st failure
    const blocked = await login('correct horse', '10.9.9.1')
    expect(blocked.status).toBe(403)
    expect(blocked.headers.get('set-cookie')).toBeNull()
    expect((await login('correct horse', '10.9.9.2')).status).toBe(200) // another IP is unaffected
    // player-token misses live in a separate bucket
    expect((await call('GET', '/api/player/view', { token: 'f'.repeat(32), ip: '10.9.9.1' })).status).toBe(404)
  })
  it('lets the failure window expire', async () => {
    for (let i = 0; i < 21; i++) await call('POST', '/api/admin/login', { body: { password: 'x' }, ip: '10.9.9.3' })
    expect((await call('POST', '/api/admin/login', { body: { password: 'correct horse' }, ip: '10.9.9.3' })).status).toBe(403)
    await (t.db.pool as unknown as { query: (s: string) => Promise<unknown> }).query(`update lookup_failures set at = now() - interval '11 minutes'`)
    expect((await call('POST', '/api/admin/login', { body: { password: 'correct horse' }, ip: '10.9.9.3' })).status).toBe(200)
  })
})

describe('admin flow and player routes', () => {
  it('creates a season, adds players, claims, locks with an empty-square warning, then refuses claims', async () => {
    const id = await newSeason()
    expect((await call('GET', '/api/admin/seasons', { cookie })).json).toEqual(
      expect.arrayContaining([{ id, name: 'SB 2027', locked: false }]))
    const ann = await newPlayer(id, 'Ann')
    expect(ann.link).toBe(`/p/${ann.token}`)
    const bob = await newPlayer(id, 'Bob')

    expect((await call('POST', '/api/player/claim', { token: ann.token, body: { quarter: 'Q1', row: 3, col: 4 } })).status).toBe(200)
    const taken = await call('POST', '/api/player/claim', { token: bob.token, body: { quarter: 'Q1', row: 3, col: 4 } })
    expect(taken.status).toBe(409)
    expect(taken.json.error).toBe('TAKEN')
    expect((await call('POST', '/api/player/claim', { token: bob.token, body: { quarter: 'Q1', row: 0, col: 0 } })).status).toBe(200)
    expect((await call('POST', '/api/player/release', { token: bob.token, body: { quarter: 'Q1', row: 0, col: 0 } })).status).toBe(200)

    const view = await call('GET', '/api/player/view', { token: ann.token })
    expect(view.status).toBe(200)
    expect(view.json.me.name).toBe('Ann')
    expect(view.json.boards.Q1.squares).toEqual([{ row: 3, col: 4, playerName: 'Ann', mine: true }])
    expect(view.text).not.toContain(bob.token)

    const admin = await call('GET', `/api/admin/seasons/${id}`, { cookie })
    expect(admin.status).toBe(200)
    expect(admin.json.players.map((p: { token: string }) => p.token)).toEqual([ann.token, bob.token])

    const warn = await call('POST', `/api/admin/seasons/${id}/lock`, { cookie, body: {} })
    expect(warn.status).toBe(409)
    expect(warn.json).toEqual({ error: 'CONFLICT', message: expect.any(String), emptySquares: { Q1: 99, Q2: 100, Q3: 100, FINAL: 100 } })
    expect((await call('GET', `/api/admin/seasons/${id}`, { cookie })).json.season.locked).toBe(false)
    const locked = await call('POST', `/api/admin/seasons/${id}/lock`, { cookie, body: { confirmEmpty: true } })
    expect(locked.status).toBe(200)
    expect(locked.json.lockedAt).toEqual(expect.any(String))

    const late = await call('POST', '/api/player/claim', { token: bob.token, body: { quarter: 'Q1', row: 5, col: 5 } })
    expect(late.status).toBe(423)
    expect(late.json).toEqual({ error: 'LOCKED', message: expect.any(String) })
    const after = await call('GET', '/api/player/view', { token: bob.token })
    expect(after.json.boards.Q1.rowNumbers).toHaveLength(10)
    expect(after.json.audit.length).toBeGreaterThan(0)
    for (const p of [ann, bob]) expect(after.text).not.toContain(p.token)
  })

  it('returns 404 for a bad or missing player token', async () => {
    const r = await call('POST', '/api/player/claim', { token: 'f'.repeat(32), body: { quarter: 'Q1', row: 0, col: 0 } })
    expect(r.status).toBe(404)
    expect(r.json.error).toBe('NOT_FOUND')
    expect((await call('GET', '/api/player/view')).status).toBe(404)
  })

  it('manages players, paid, scores, decisions, trivia and the feed poll', async () => {
    const id = await newSeason()
    const ann = await newPlayer(id, 'Ann')
    const cy = await newPlayer(id, 'Cy')
    expect((await call('POST', `/api/admin/seasons/${id}/players/${ann.id}/paid`, { cookie, body: { paid: true } })).status).toBe(200)
    const re = await call('POST', `/api/admin/seasons/${id}/players/${ann.id}/reissue`, { cookie, body: {} })
    expect(re.status).toBe(200)
    expect(re.json.token).not.toBe(ann.token)
    expect((await call('GET', '/api/player/view', { token: ann.token })).status).toBe(404)
    expect((await call('DELETE', `/api/admin/seasons/${id}/players/${cy.id}`, { cookie })).status).toBe(200)
    expect((await call('PATCH', `/api/admin/seasons/${id}`, { cookie, body: { squaresPerPlayer: 10 } })).json.warnings).toHaveLength(1)

    expect((await call('POST', `/api/admin/seasons/${id}/questions/seed`, { cookie, body: { year: 2027 } })).status).toBe(200)
    expect((await call('POST', `/api/admin/seasons/${id}/questions/draw`, { cookie, body: {} })).status).toBe(200)
    expect((await call('POST', `/api/admin/seasons/${id}/questions/21/swap`, { cookie,
      body: { custom: { kind: 'num', prompt: 'Total points?', options: null } } })).status).toBe(200)
    let admin = (await call('GET', `/api/admin/seasons/${id}`, { cookie })).json
    const q1 = admin.trivia.questions[0]
    const value = q1.kind === 'ou' ? 'over' : q1.options[0].key
    const ans = await call('POST', '/api/player/answer', { token: re.json.token, body: { questionId: q1.id, value } })
    expect(ans.status).toBe(200)
    expect((await call('POST', '/api/player/answer', { token: re.json.token, body: { questionId: q1.id, value: 'maybe?' } })).status).toBe(400)
    expect((await call('PUT', `/api/admin/seasons/${id}/questions/${q1.id}/correct`, { cookie, body: { correct: value } })).status).toBe(200)
    expect((await call('POST', `/api/admin/seasons/${id}/questions/${admin.trivia.questions[1].id}/void`, { cookie, body: {} })).status).toBe(200)

    await call('POST', `/api/admin/seasons/${id}/lock`, { cookie, body: { confirmEmpty: true } })
    expect((await call('PUT', `/api/admin/seasons/${id}/scores/Q1`, { cookie, body: { a: 7, b: 3 } })).status).toBe(200)
    expect((await call('PUT', `/api/admin/seasons/${id}/scores/Q5`, { cookie, body: { a: 7, b: 3 } })).status).toBe(400)
    const poll = await call('POST', `/api/admin/seasons/${id}/poll`, { cookie, body: {} })
    expect(poll.status).toBe(200)
    expect(poll.json).toEqual({ changedQuarters: ['Q2'] }) // Q1 was entered by hand, so the feed leaves it alone
    expect((await call('POST', `/api/admin/seasons/${id}/decisions`, { cookie, body: { quarter: 'Q1', note: 'rolled by hand' } })).status).toBe(200)
    admin = (await call('GET', `/api/admin/seasons/${id}`, { cookie })).json
    expect(admin.results[0]).toMatchObject({ quarter: 'Q1', complete: true, decided: true, needsAdminDecision: false })
    expect(admin.scores.Q1).toEqual({ a: 7, b: 3, source: 'manual' })
    expect(admin.trivia.questions[0].correct).toBe(value)
    expect(admin.trivia.questions[1].voided).toBe(true)
    expect(admin.players).toHaveLength(1)
    expect(admin.players[0]).toMatchObject({ name: 'Ann', paid: true, token: re.json.token })
  })

  it('copies a season and lists NFL teams', async () => {
    const id = await newSeason()
    await newPlayer(id, 'Ann')
    const copy = await call('POST', `/api/admin/seasons/${id}/copy`, { cookie, body: { name: 'SB 2028' } })
    expect(copy.status).toBe(200)
    expect((await call('GET', `/api/admin/seasons/${copy.json.id}`, { cookie })).json.players[0].name).toBe('Ann')
    const teamsApi = client(createApi({
      db: t.db, env, blobs,
      fetchFn: (async () => new Response(JSON.stringify({ sports: [{ leagues: [{ teams: [
        { team: { abbreviation: 'sea', shortDisplayName: 'Seahawks', color: '002a5c', logos: [] } }] }] }] }))) as unknown as typeof fetch,
    }))
    const teams = await teamsApi('GET', '/api/admin/teams', { cookie })
    expect(teams.status).toBe(200)
    expect(teams.json[0]).toMatchObject({ key: 'SEA', name: 'Seahawks' })
  })
})

describe('request validation', () => {
  it('rejects writes that are not application/json', async () => {
    const id = await newSeason()
    const r = await call('POST', `/api/admin/seasons/${id}/players`, { cookie, raw: '{"name":"Zed"}', contentType: 'text/plain' })
    expect(r.status).toBe(400)
    expect(r.json.error).toBe('INVALID')
    expect((await call('POST', '/api/player/claim', { token: 'x', raw: '{}', contentType: null })).status).toBe(400)
  })
  it('rejects a body that is not JSON, or not an object', async () => {
    const id = await newSeason()
    expect((await call('POST', `/api/admin/seasons/${id}/players`, { cookie, raw: '{name: Zed' })).status).toBe(400)
    expect((await call('POST', `/api/admin/seasons/${id}/players`, { cookie, raw: '["Zed"]' })).status).toBe(400)
    expect((await call('POST', '/api/admin/login', { raw: 'not json' })).status).toBe(400)
  })
  it('refuses team changes after questions are drawn with 409; colour-only updates still work (final review C2)', async () => {
    const id = await newSeason()
    expect((await call('POST', `/api/admin/seasons/${id}/questions/seed`, { cookie, body: { year: 2027 } })).status).toBe(200)
    expect((await call('POST', `/api/admin/seasons/${id}/questions/draw`, { cookie })).status).toBe(200)
    const b = seasonBody()
    const swap = await call('PATCH', `/api/admin/seasons/${id}`, { cookie, body: { teamA: b.teamB, teamB: b.teamA } })
    expect(swap.status).toBe(409)
    expect(swap.json).toEqual({ error: 'CONFLICT', message: "Teams can't change after questions are drawn, because the questions name the teams. Colors and logos can still change. To use different teams, start a new season." })
    const recolor = await call('PATCH', `/api/admin/seasons/${id}`, { cookie, body: { teamA: { ...b.teamA, color: '#111111' }, teamB: b.teamB } })
    expect(recolor.status).toBe(200)
    expect((await call('GET', `/api/admin/seasons/${id}`, { cookie })).json.season.teams.A.color).toBe('#111111')
  })

  it('routes by the request pathname: /api/... (config.path) and /.netlify/functions/api/... (final review I1)', async () => {
    const a = await call('GET', '/api/player/view', { token: 'nope' })
    expect(a.status).toBe(404)
    expect(a.json).toEqual({ error: 'NOT_FOUND', message: 'Not on the list' })
    const b = await call('GET', '/.netlify/functions/api/player/view', { token: 'nope' })
    expect(b.json).toEqual({ error: 'NOT_FOUND', message: 'Not on the list' })
    expect((await call('GET', '/api/nope')).json).toEqual({ error: 'NOT_FOUND', message: 'No such route' })
  })

  it('rejects non-numeric ids with 400 and bad season input with 400', async () => {
    expect((await call('GET', '/api/admin/seasons/abc', { cookie })).status).toBe(400)
    expect((await call('GET', '/api/admin/seasons/0', { cookie })).status).toBe(400)
    const id = await newSeason()
    expect((await call('DELETE', `/api/admin/seasons/${id}/players/abc`, { cookie })).status).toBe(400)
    expect((await call('PUT', `/api/admin/seasons/${id}/questions/1e3/correct`, { cookie, body: { correct: 'A' } })).status).toBe(400)
    expect((await call('POST', '/api/admin/seasons', { cookie, body: { ...seasonBody(), kickoffAt: 'tomorrow' } })).status).toBe(400)
    expect((await call('POST', '/api/admin/seasons', { cookie, body: { ...seasonBody(), payoutCents: null } })).status).toBe(400)
    expect((await call('POST', '/api/admin/seasons', { cookie, body: { ...seasonBody(), teamA: { name: 'x' } } })).status).toBe(400)
    expect((await call('PATCH', `/api/admin/seasons/${id}`, { cookie, body: { bogus: 1 } })).status).toBe(400)
    // final review M6: the same team on both sides is refused, on create and on update
    const same = await call('POST', '/api/admin/seasons', { cookie, body: { ...seasonBody(), teamB: team('SEA', 'Seahawks') } })
    expect(same.status).toBe(400)
    expect(same.json.error).toBe('INVALID')
    expect((await call('PATCH', `/api/admin/seasons/${id}`, { cookie, body: { teamA: team('NE', 'Patriots'), teamB: team('NE', 'Patriots') } })).status).toBe(400)
    expect((await call('PATCH', `/api/admin/seasons/${id}`, { cookie, body: { teamA: team('NE', 'Patriots') } })).status).toBe(400)
    expect((await call('GET', '/api/nothing-here')).status).toBe(404)
  })
  it('hides internals in 500 responses', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = { pool: { connect: async () => { throw new Error('relation "secret_table" does not exist') } } } as unknown as Db
    const r = await client(createApi({ db: broken, env, blobs }))('GET', '/api/admin/seasons/1', { cookie })
    expect(r.status).toBe(500)
    expect(r.json).toEqual({ error: 'INTERNAL' })
    expect(r.text).not.toContain('secret_table')
    expect(spy).toHaveBeenCalled()
    for (const args of spy.mock.calls) for (const a of args) expect(typeof a === 'string' || typeof a === 'undefined').toBe(true)
    spy.mockRestore()
  })
})

describe('logos', () => {
  it('stores a team logo, links it from the view, and serves it with safe headers', async () => {
    const id = await newSeason()
    const set = await call('POST', `/api/admin/seasons/${id}/teams/A/logo`, { cookie, body: { url: 'https://a.espncdn.com/i/teamlogos/nfl/500/sea.png' } })
    expect(set.status).toBe(200)
    const admin = (await call('GET', `/api/admin/seasons/${id}`, { cookie })).json
    expect(admin.season.teamA.logoUrl).toBe('/api/logo/SEA')
    expect(admin.season.teams.A.logoKey).toBe('logos/SEA')
    expect((await call('POST', `/api/admin/seasons/${id}/teams/C/logo`, { cookie, body: { url: 'https://a.espncdn.com/x.png' } })).status).toBe(400)

    const res = await call('GET', '/api/logo/SEA')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toBe('sandbox')
    expect(res.headers.get('cache-control')).toBe('public, max-age=86400')
    expect((await call('GET', '/api/logo/sea')).status).toBe(404)
    expect((await call('GET', '/api/logo/..%2Fx')).status).toBe(404)
    expect((await call('GET', '/api/logo/TOOLONG')).status).toBe(404)
    expect((await call('GET', '/api/logo/XYZ')).status).toBe(404)
  })
})
