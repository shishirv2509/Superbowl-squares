import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { GameError } from './errors'
import type { Db } from './tx'

export interface AuthEnv { ADMIN_PASSWORD: string; SESSION_SECRET: string }

const COOKIE_NAME = 'admin_session'
const SESSION_SECONDS = 12 * 60 * 60
const MIN_SECRET_LENGTH = 16
const MIN_PASSWORD_LENGTH = 12
const MAX_MISSES = 20
const MISS_WINDOW_MINUTES = 10

export function newToken(): string {
  return randomBytes(16).toString('hex')
}

function safeEqual(a: string, b: string): boolean {
  // Hash first so both buffers have equal length.
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}

function envIsUsable(env: AuthEnv): boolean {
  return (
    typeof env.ADMIN_PASSWORD === 'string' && env.ADMIN_PASSWORD.length >= MIN_PASSWORD_LENGTH &&
    typeof env.SESSION_SECRET === 'string' && env.SESSION_SECRET.length >= MIN_SECRET_LENGTH
  )
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url')
}

export function adminLogin(password: string, env: AuthEnv, now: Date = new Date()): string | null {
  if (!envIsUsable(env) || typeof password !== 'string') return null
  if (!safeEqual(password, env.ADMIN_PASSWORD)) return null
  const payload = String(now.getTime() + SESSION_SECONDS * 1000)
  const value = `${payload}.${sign(payload, env.SESSION_SECRET)}`
  return `${COOKIE_NAME}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_SECONDS}`
}

export function requireAdmin(cookieHeader: string | null, env: AuthEnv, now: Date = new Date()): void {
  const forbidden = () => new GameError('FORBIDDEN')
  if (!envIsUsable(env)) throw forbidden()
  const raw = (cookieHeader ?? '')
    .split(';')
    .map((s) => s.trim())
    .find((s) => s.startsWith(`${COOKIE_NAME}=`))
  if (!raw) throw forbidden()
  const [payload, sig, ...rest] = raw.slice(COOKIE_NAME.length + 1).split('.')
  if (!payload || !sig || rest.length) throw forbidden()
  if (!safeEqual(sig, sign(payload, env.SESSION_SECRET))) throw forbidden()
  const expiresAt = Number(payload)
  if (!Number.isFinite(expiresAt) || now.getTime() > expiresAt) throw forbidden()
}

export async function playerByToken(
  db: Db,
  rawToken: string,
  ip: string,
): Promise<{ id: number; seasonId: number; name: string }> {
  // A valid token always works, whoever else shares this IP (one household or venue Wi-Fi);
  // only failed lookups are counted, and the limit only ever refuses failed lookups.
  const token = rawToken.trim().toLowerCase()
  const rows = await db.sql`
    select id, season_id, name from players where token = ${token}`
  const row = (rows as { id: string | number; season_id: string | number; name: string }[])[0]
  if (row) return { id: Number(row.id), seasonId: Number(row.season_id), name: row.name }

  const misses = async () => {
    const rows = await db.sql`
      select count(*)::int as n from lookup_failures
      where ip = ${ip} and at > now() - make_interval(mins => ${MISS_WINDOW_MINUTES})`
    return Number((rows as { n: number }[])[0].n)
  }
  // Already over the limit: refuse without recording more (the table cannot be grown without bound).
  if ((await misses()) > MAX_MISSES) throw new GameError('FORBIDDEN', 'Too many attempts')
  await db.sql`insert into lookup_failures (ip) values (${ip})`
  if ((await misses()) > MAX_MISSES) throw new GameError('FORBIDDEN', 'Too many attempts')
  throw new GameError('NOT_FOUND', 'Not on the list')
}
