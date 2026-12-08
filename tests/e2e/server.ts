// E2E test harness ONLY (never deployed): serves public/ with the netlify.toml rewrites
// (/p/* -> player.html, /admin -> admin.html) and the netlify.toml [[headers]] (CSP etc., so violations
// surface in the browser), mounts the API function at /api/* (as its config.path does on Netlify)
// over the in-memory test database,
// plus /__test/* hooks so specs can seed a fresh season and act as the admin or another player.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { createApi } from '../../netlify/functions/api'
import type { BlobStore } from '../../netlify/lib/teams'
import { makeTestDb } from '../helpers/testdb'

const PORT = Number(process.env.E2E_PORT ?? 8788)
const root = fileURLToPath(new URL('../../public', import.meta.url))
const env = { ADMIN_PASSWORD: 'e2e-admin-password', SESSION_SECRET: 'e'.repeat(32) }
// The site-wide headers from netlify.toml ([[headers]] for = "/*"), applied to every static file.
const SITE_HEADERS: Record<string, string> = Object.fromEntries(
  [...readFileSync(fileURLToPath(new URL('../../netlify.toml', import.meta.url)), 'utf8')
    .split('[headers.values]')[1]?.matchAll(/^\s*([A-Za-z-]+)\s*=\s*"([^"]*)"\s*$/gm) ?? []].map((m) => [m[1], m[2]]))
if (!SITE_HEADERS['Content-Security-Policy']) throw new Error('netlify.toml has no Content-Security-Policy header')
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
}

// A tiny stand-in logo for team A; team B has no logo so the UI's monogram fallback is exercised.
const LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><circle cx="24" cy="24" r="23" fill="#002244"/><circle cx="24" cy="24" r="19" fill="none" stroke="#69be28" stroke-width="3"/><text x="24" y="29.5" text-anchor="middle" font-family="Arial,sans-serif" font-weight="800" font-size="15" fill="#fff">SEA</text></svg>'

function memStore(): BlobStore {
  const m = new Map<string, { data: ArrayBuffer; metadata: Record<string, unknown> }>()
  return {
    async set(key, data, opts) { m.set(key, { data: data.slice(0), metadata: opts?.metadata ?? {} }) },
    async getWithMetadata(key) { return m.get(key) ?? null },
  }
}

const t = await makeTestDb()
const blobs = memStore()
await blobs.set('logos/SEA', new TextEncoder().encode(LOGO_SVG).buffer as ArrayBuffer, { metadata: { contentType: 'image/svg+xml' } })
// No network in tests: the NFL team list comes from the recorded ESPN fixture, and any team logo
// download (a.espncdn.com) gets a small SVG badge.
const TEAMS_FIXTURE = readFileSync(fileURLToPath(new URL('../fixtures/espn-teams.json', import.meta.url)), 'utf8')
const fetchFn = (async (input: string | URL | Request) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (url.hostname === 'site.api.espn.com' && url.pathname.endsWith('/nfl/teams')) {
    return new Response(TEAMS_FIXTURE, { headers: { 'content-type': 'application/json' } })
  }
  if (url.hostname === 'a.espncdn.com') {
    const abbr = (url.pathname.split('/').pop() ?? 'x').replace(/\.\w+$/, '').toUpperCase().slice(0, 3)
    return new Response(LOGO_SVG.replace('SEA', abbr), { headers: { 'content-type': 'image/svg+xml' } })
  }
  return new Response('blocked in e2e', { status: 502 })
}) as typeof fetch
const rawApi = createApi({ db: t.db, env, blobs, fetchFn })
// The in-memory PGlite server is ONE session. testdb.ts serialises pool.connect(), but db.sql
// (pool.query) bypasses that, so e.g. the lookup_failures insert for a bad token could run inside
// another request's open read-only snapshot and poison the session. Run API requests one at a time.
let tail: Promise<unknown> = Promise.resolve()
const api = (req: Request, ip: string): Promise<Response> => {
  const run = tail.then(() => rawApi(req, ip).then(async (r) => new Response(await r.arrayBuffer(), { status: r.status, headers: r.headers })))
  tail = run.catch(() => {})
  return run
}

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: RequestInit = { method, headers: { ...headers } }
  if (method !== 'GET') {
    (init.headers as Record<string, string>)['content-type'] = 'application/json'
    init.body = JSON.stringify(body ?? {})
  }
  const res = await api(new Request(`http://harness${path}`, init), '127.0.0.9')
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers }
}

const login = await call('POST', '/api/admin/login', { password: env.ADMIN_PASSWORD })
const cookie = login.headers.get('set-cookie')!.split(';')[0]
const admin = (method: string, path: string, body?: unknown) => call(method, path, body, { cookie })
const must = <T extends { status: number; json: any }>(r: T, what: string): T => {
  if (r.status !== 200) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.json)}`)
  return r
}
must(await admin('POST', '/api/admin/seasons/1/questions/seed', { year: 2027 }), 'seed pool')

let seasons = 0
async function resetSeason(opts: { trivia?: boolean; squaresPerPlayer?: number }) {
  const r = must(await admin('POST', '/api/admin/seasons', {
    name: `E2E ${++seasons}`,
    teamA: { key: 'SEA', name: 'Seahawks', abbr: 'SEA', color: '#002244', color2: '#69be28', logoKey: 'logos/SEA' },
    teamB: { key: 'KC', name: 'Chiefs', abbr: 'KC', color: '#e31837', color2: '#ffb81c', logoKey: null },
    kickoffAt: '2027-02-14T23:30:00Z', squaresPerPlayer: opts.squaresPerPlayer ?? 5, buyInCents: 2000,
    payoutCents: { Q1: 1000, Q2: 1000, Q3: 1000, FINAL: 2000, TRIVIA: 1000 }, autolockEnabled: false,
  }), 'create season')
  const id = r.json.id as number
  const players: Record<string, string> = {}
  for (const name of ['Dana Reyes', 'Marcus Thompson', 'Kim Park']) {
    players[name.split(' ')[0].toLowerCase()] = must(await admin('POST', `/api/admin/seasons/${id}/players`, { name }), 'add player').json.token
  }
  if (opts.trivia !== false) must(await admin('POST', `/api/admin/seasons/${id}/questions/draw`, {}), 'draw questions')
  return { seasonId: id, players }
}

async function readJson(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  return Buffer.concat(chunks)
}

function send(res: ServerResponse, status: number, body: string | Uint8Array, headers: Record<string, string> = {}) {
  res.writeHead(status, headers)
  res.end(body)
}

async function serveFile(res: ServerResponse, rel: string) {
  const file = normalize(join(root, rel))
  if (!file.startsWith(root)) return send(res, 404, 'Not found')
  try {
    const data = await readFile(file)
    send(res, 200, data, { ...SITE_HEADERS, 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' })
  } catch {
    send(res, 404, 'Not found', { 'content-type': 'text/plain' })
  }
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://localhost:${PORT}`)
    const body = await readJson(req)
    if (url.pathname.startsWith('/__test/')) {
      const input = body.length ? JSON.parse(body.toString()) : {}
      if (url.pathname === '/__test/health') return send(res, 200, 'ok')
      if (url.pathname === '/__test/reset') return send(res, 200, JSON.stringify(await resetSeason(input)), { 'content-type': 'application/json' })
      if (url.pathname === '/__test/admin') {
        const r = await admin(input.method, input.path, input.body)
        return send(res, r.status, JSON.stringify(r.json), { 'content-type': 'application/json' })
      }
      return send(res, 404, 'No such hook')
    }
    if (url.pathname.startsWith('/api/')) {
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v)
      const r = await api(new Request(url, { method: req.method, headers, body: body.length ? new Uint8Array(body) : undefined }), req.socket.remoteAddress ?? 'unknown')
      const out: Record<string, string> = {}
      r.headers.forEach((v, k) => { out[k] = v })
      return send(res, r.status, new Uint8Array(await r.arrayBuffer()), out)
    }
    if (url.pathname.startsWith('/p/')) return serveFile(res, 'player.html')
    if (url.pathname === '/admin') return serveFile(res, 'admin.html')
    return serveFile(res, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname))
  } catch (err) {
    console.error('harness error', err)
    send(res, 500, 'harness error')
  }
}).listen(PORT, () => console.log(`e2e harness on http://localhost:${PORT}`))
