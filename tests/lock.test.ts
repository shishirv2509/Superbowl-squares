import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { makeTestDb } from './helpers/testdb'
import { GameError } from '../netlify/lib/errors'
import { addPlayer, createSeason } from '../netlify/lib/seasons'
import { claimSquare } from '../netlify/lib/squares'
import { AUTO_LOCK_LEAD_MINUTES, autoLockDue, emptySquares, lockGame, runAutoLock } from '../netlify/lib/lock'

let t: Awaited<ReturnType<typeof makeTestDb>>
const pool = () => t.db.pool as unknown as Pool
const team = (k: string) => ({ key: k, name: k, abbr: k, color: '#000', color2: '#fff', logoKey: null })

async function season(kickoffAt = new Date('2099-02-14T23:30:00Z'), autolockEnabled = true) {
  const { id } = await createSeason(t.db, {
    name: 'S', teamA: team('a'), teamB: team('b'), kickoffAt, squaresPerPlayer: 5, buyInCents: 2000,
    payoutCents: { Q1: 10000, Q2: 20000, Q3: 10000, FINAL: 40000, TRIVIA: 20000 }, autolockEnabled,
  })
  return id
}
const numbers = async (seasonId: number) =>
  (await pool().query(`select quarter, row_numbers, col_numbers from boards where season_id = $1 order by quarter`, [seasonId])).rows
const lockedAt = async (seasonId: number) =>
  (await pool().query(`select locked_at from seasons where id = $1`, [seasonId])).rows[0].locked_at as Date | null
const auditCount = async (seasonId: number, action: string) =>
  Number((await pool().query(`select count(*) n from audit_log where season_id = $1 and action = $2`, [seasonId, action])).rows[0].n)

beforeAll(async () => { t = await makeTestDb() })
afterAll(async () => { await t.stop() })

describe('lockGame', () => {
  it('draws 10 distinct digits per axis on all four boards, independently', async () => {
    const id = await season()
    const r = await lockGame(t.db, id, 'admin')
    expect(r.alreadyLocked).toBe(false)
    expect(r.lockedAt).toBeInstanceOf(Date)
    const boards = await numbers(id)
    expect(boards).toHaveLength(4)
    const arrays: string[] = []
    for (const b of boards) {
      for (const axis of [b.row_numbers, b.col_numbers] as number[][]) {
        expect([...axis].sort((a, c) => a - c)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
        arrays.push(axis.join(','))
      }
    }
    expect(new Set(arrays).size).toBeGreaterThan(1)
    expect(await lockedAt(id)).toEqual(r.lockedAt)
    expect(await auditCount(id, 'lock')).toBe(1)
  })

  it('a second lock reports alreadyLocked and leaves numbers and audit untouched', async () => {
    const id = await season()
    const first = await lockGame(t.db, id, 'admin')
    const before = await numbers(id)
    const second = await lockGame(t.db, id, 'system')
    expect(second.alreadyLocked).toBe(true)
    expect(second.lockedAt).toEqual(first.lockedAt)
    expect(await numbers(id)).toEqual(before)
    expect(await auditCount(id, 'lock')).toBe(1)
  })

  it('locks with all 400 squares empty and reports empties per board', async () => {
    const id = await season()
    expect(await emptySquares(t.db, id)).toEqual({ Q1: 100, Q2: 100, Q3: 100, FINAL: 100 })
    const p = (await addPlayer(t.db, id, 'Ann')).id
    await claimSquare(t.db, p, 'Q1', 0, 0)
    await claimSquare(t.db, p, 'FINAL', 1, 1)
    expect(await emptySquares(t.db, id)).toEqual({ Q1: 99, Q2: 100, Q3: 100, FINAL: 99 })
    expect((await lockGame(t.db, id, 'admin')).alreadyLocked).toBe(false)
  })

  it('rejects an unknown season', async () => {
    const err = await lockGame(t.db, 999999, 'admin').then(() => null, (e) => e)
    expect(err).toBeInstanceOf(GameError)
    expect(err.code).toBe('NOT_FOUND')
  })

  it('two concurrent locks yield exactly one draw', async () => {
    const id = await season()
    const rs = await Promise.all([lockGame(t.db, id, 'admin'), lockGame(t.db, id, 'system')])
    expect(rs.filter((r) => r.alreadyLocked)).toHaveLength(1)
    expect(rs[0].lockedAt).toEqual(rs[1].lockedAt)
    expect(await auditCount(id, 'lock')).toBe(1)
    const after = await numbers(id)
    await lockGame(t.db, id, 'admin')
    expect(await numbers(id)).toEqual(after)
  })

  it('claims racing a lock either land before the lock or fail LOCKED', async () => {
    const id = await season()
    const players: number[] = []
    for (let i = 0; i < 20; i++) players.push((await addPlayer(t.db, id, `P${i}`)).id)
    const claims = players.map((p, i) => claimSquare(t.db, p, 'Q1', Math.floor(i / 10), i % 10))
    const [lock, ...results] = await Promise.all([
      lockGame(t.db, id, 'admin'),
      ...claims.map((c) => c.then(() => 'OK', (e: GameError) => e.code)),
    ])
    expect(lock.alreadyLocked).toBe(false)
    const present = new Set(
      (await pool().query(
        `select s.player_id from squares s join boards b on b.id = s.board_id where b.season_id = $1`, [id],
      )).rows.map((r) => Number(r.player_id)))
    results.forEach((r, i) => {
      expect(['OK', 'LOCKED']).toContain(r)
      expect(present.has(players[i])).toBe(r === 'OK')
    })
    // Nothing can land after the lock committed.
    await expect(claimSquare(t.db, players[0], 'Q2', 9, 9)).rejects.toMatchObject({ code: 'LOCKED' })
    const stable = (await pool().query(
      `select count(*)::int n from squares s join boards b on b.id = s.board_id where b.season_id = $1`, [id])).rows[0].n
    expect(stable).toBe(present.size)
  })
})

// Needs real row locks, so only meaningful on a real Postgres server (see test:pg).
describe.skipIf(!process.env.TEST_DATABASE_URL)('lock row-lock behaviour (real Postgres)', () => {
  const pending = (p: Promise<unknown>) =>
    Promise.race([p.then(() => 'done', () => 'done'), new Promise((r) => setTimeout(() => r('pending'), 400))])

  it('lock waits for an in-flight claim (share lock) and then draws exactly once, even with two lockers', async () => {
    const id = await season()
    const p = (await addPlayer(t.db, id, 'Ann')).id
    const holder = await pool().connect()
    try {
      await holder.query('begin')
      await holder.query(`select 1 from seasons where id = $1 for share`, [id])
      const a = lockGame(t.db, id, 'admin')
      const b = lockGame(t.db, id, 'system')
      expect(await pending(a)).toBe('pending')
      expect(await pending(b)).toBe('pending')
      const board = (await holder.query(`select id from boards where season_id = $1 and quarter = 'Q1'`, [id])).rows[0].id
      await holder.query(`insert into squares (board_id, row_idx, col_idx, player_id) values ($1, 0, 0, $2)`, [board, p])
      await holder.query('commit')
      const rs = await Promise.all([a, b])
      expect(rs.filter((r) => r.alreadyLocked)).toHaveLength(1)
      expect(await auditCount(id, 'lock')).toBe(1)
    } finally { holder.release() }
    expect((await emptySquares(t.db, id)).Q1).toBe(99)
  })

  it('a claim that arrives while the lock transaction is open fails LOCKED, never lands', async () => {
    const id = await season()
    const p = (await addPlayer(t.db, id, 'Ann')).id
    const holder = await pool().connect()
    try {
      await holder.query('begin')
      await holder.query(`select 1 from seasons where id = $1 for update`, [id])
      await holder.query(`update seasons set locked_at = now() where id = $1`, [id])
      const claim = claimSquare(t.db, p, 'Q1', 5, 5)
      expect(await pending(claim)).toBe('pending')
      await holder.query('commit')
      await expect(claim).rejects.toMatchObject({ code: 'LOCKED' })
    } finally { holder.release() }
    expect((await emptySquares(t.db, id)).Q1).toBe(100)
  })
})

describe('auto-lock', () => {
  const now = new Date('2027-02-14T23:30:00Z')

  it('picks only enabled, due, unlocked seasons', async () => {
    const due = await season(new Date('2027-02-14T23:00:00Z'))
    const future = await season(new Date('2027-02-15T00:30:00Z')) // more than the 30-minute lead away
    const off = await season(new Date('2027-02-14T23:00:00Z'), false)
    const locked = await season(new Date('2027-02-14T23:00:00Z'))
    await lockGame(t.db, locked, 'admin')
    const ids = await autoLockDue(t.db, now)
    expect(ids).toContain(due)
    for (const x of [future, off, locked]) expect(ids).not.toContain(x)
    await runAutoLock(t.db, now)
    expect(await lockedAt(due)).not.toBeNull()
    expect(await lockedAt(future)).toBeNull()
    expect(await lockedAt(off)).toBeNull()
  })

  it('is idempotent and does not redraw an already-locked season', async () => {
    const id = await season(new Date('2027-02-14T23:00:00Z'))
    await runAutoLock(t.db, now)
    const before = await numbers(id)
    const at = await lockedAt(id)
    await runAutoLock(t.db, now)
    expect(await numbers(id)).toEqual(before)
    expect(await lockedAt(id)).toEqual(at)
    expect(await auditCount(id, 'lock')).toBe(1)
    expect((await pool().query(`select actor from audit_log where season_id = $1 and action = 'lock'`, [id])).rows[0].actor).toBe('system')
  })

  it(`fires ${AUTO_LOCK_LEAD_MINUTES} minutes before kickoff, not at kickoff (final review C3)`, async () => {
    expect(AUTO_LOCK_LEAD_MINUTES).toBe(30)
    const atLead = await season(new Date('2027-02-15T00:00:00Z')) // kickoff - 30 min == now
    const justAfter = await season(new Date('2027-02-15T00:00:01Z')) // 30 min + 1 s away: not yet
    const ids = await autoLockDue(t.db, now)
    expect(ids).toContain(atLead)
    expect(ids).not.toContain(justAfter)
    expect(await autoLockDue(t.db, new Date('2027-02-14T23:30:01Z'))).toContain(justAfter)
  })

  it('keeps locking the other seasons when one lock fails (final review I4)', async () => {
    const bad = await season(new Date('2027-02-14T23:00:00Z'))
    const good = await season(new Date('2027-02-14T23:00:00Z')) // higher id: locked after the failing one
    await pool().query(`create function fail_lock() returns trigger language plpgsql as $$
      begin raise exception 'boom'; end $$`)
    await pool().query(`create trigger fail_lock before update of locked_at on seasons
      for each row when (new.id = ${bad}) execute function fail_lock()`)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await runAutoLock(t.db, now)
      expect(log).toHaveBeenCalledWith(`auto-lock: season ${bad} failed`, expect.stringContaining('boom'))
    } finally {
      log.mockRestore()
      await pool().query(`drop trigger fail_lock on seasons`)
      await pool().query(`drop function fail_lock()`)
    }
    expect(await lockedAt(bad)).toBeNull()
    expect(await lockedAt(good)).not.toBeNull()
    await runAutoLock(t.db, now)
    expect(await lockedAt(bad)).not.toBeNull()
  })

  it('reads kickoff from the database on every call', async () => {
    const id = await season(new Date('2027-02-15T00:31:00Z'))
    expect(await autoLockDue(t.db, now)).not.toContain(id)
    await pool().query(`update seasons set kickoff_at = $2 where id = $1`, [id, '2027-02-14T23:59:00Z'])
    expect(await autoLockDue(t.db, now)).toContain(id)
    await pool().query(`update seasons set autolock_enabled = false where id = $1`, [id])
    expect(await autoLockDue(t.db, now)).not.toContain(id)
  })
})
