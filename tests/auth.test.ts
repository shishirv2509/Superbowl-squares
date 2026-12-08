import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { makeTestDb } from './helpers/testdb'
import { GameError } from '../netlify/lib/errors'
import { adminLogin, newToken, playerByToken, requireAdmin } from '../netlify/lib/auth'

const env = { ADMIN_PASSWORD: 'hunter2', SESSION_SECRET: 'secret-for-tests' }
let t: Awaited<ReturnType<typeof makeTestDb>>
const pool = () => t.db.pool as unknown as Pool
const token = newToken()
let seasonId: number
let playerId: number

const team = { key: 'x', name: 'X', abbr: 'X', color: '#000', color2: '#fff', logoKey: 'x' }

beforeAll(async () => {
  t = await makeTestDb()
  const { rows: s } = await pool().query(
    `insert into seasons (name, team_a, team_b, kickoff_at, squares_per_player, buy_in_cents, payout_cents)
     values ('S', $1, $1, now(), 5, 1000, '{}') returning id`, [JSON.stringify(team)])
  seasonId = Number(s[0].id)
  const { rows: p } = await pool().query(
    `insert into players (season_id, name, name_key, token) values ($1, 'Mike', 'mike', $2) returning id`,
    [seasonId, token])
  playerId = Number(p[0].id)
})
afterAll(async () => { await t.stop() })

const cookieValue = (setCookie: string) => setCookie.split(';')[0]

function code(fn: () => unknown): string | undefined {
  try { fn() } catch (e) { return (e as GameError).code }
  return undefined
}

describe('newToken', () => {
  it('is 32 hex chars and unique', () => {
    expect(newToken()).toMatch(/^[0-9a-f]{32}$/)
    expect(newToken()).not.toBe(newToken())
  })
})

describe('admin session', () => {
  it('accepts the cookie from a correct login with the required attributes', () => {
    const c = adminLogin('hunter2', env)!
    expect(c).toContain('HttpOnly')
    expect(c).toContain('Secure')
    expect(c).toContain('SameSite=Strict')
    expect(c).toContain('Max-Age=43200')
    expect(() => requireAdmin(cookieValue(c), env)).not.toThrow()
    expect(() => requireAdmin(`a=b; ${cookieValue(c)}; c=d`, env)).not.toThrow()
  })

  it('returns null for a wrong password', () => {
    expect(adminLogin('nope', env)).toBeNull()
    expect(adminLogin('', env)).toBeNull()
  })

  it('rejects missing cookies', () => {
    expect(code(() => requireAdmin(null, env))).toBe('FORBIDDEN')
    expect(code(() => requireAdmin('', env))).toBe('FORBIDDEN')
  })

  it('rejects a tampered cookie', () => {
    const v = cookieValue(adminLogin('hunter2', env)!)
    const last = v.slice(-1)
    const flipped = v.slice(0, -1) + (last === 'A' ? 'B' : 'A')
    expect(code(() => requireAdmin(flipped, env))).toBe('FORBIDDEN')
  })

  it('rejects a cookie signed with a different secret', () => {
    const v = cookieValue(adminLogin('hunter2', env)!)
    expect(code(() => requireAdmin(v, { ...env, SESSION_SECRET: 'other' }))).toBe('FORBIDDEN')
  })

  it('rejects a cookie older than 12 hours', () => {
    const issued = new Date('2026-01-01T00:00:00Z')
    const v = cookieValue(adminLogin('hunter2', env, issued)!)
    expect(() => requireAdmin(v, env, new Date(issued.getTime() + 11 * 3600_000))).not.toThrow()
    expect(code(() => requireAdmin(v, env, new Date(issued.getTime() + 12 * 3600_000 + 1000)))).toBe('FORBIDDEN')
  })
})

describe('playerByToken', () => {
  it('accepts an upper-case, padded token', async () => {
    const p = await playerByToken(t.db, `  ${token.toUpperCase()} `, '1.1.1.1')
    expect(p).toEqual({ id: playerId, seasonId, name: 'Mike' })
  })

  it('throws NOT_FOUND for truncated and empty tokens without leaking player data', async () => {
    for (const bad of [token.slice(0, 10), '']) {
      const err = await playerByToken(t.db, bad, '2.2.2.2').catch((e) => e)
      expect(err).toBeInstanceOf(GameError)
      expect(err.code).toBe('NOT_FOUND')
      expect(err.message).not.toMatch(/mike/i)
      expect(err.message).not.toContain(token)
    }
  })

  it('blocks the 21st miss from one ip but not other ips', async () => {
    const ip = '3.3.3.3'
    for (let i = 0; i < 20; i++) {
      await expect(playerByToken(t.db, 'nope', ip)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    }
    await expect(playerByToken(t.db, 'nope', ip)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(playerByToken(t.db, 'nope', '4.4.4.4')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})
