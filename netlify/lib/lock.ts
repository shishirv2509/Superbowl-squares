import type { PoolClient } from 'pg'
import { GameError } from './errors'
import { audit } from './audit'
import { drawNumbers } from './rules/board'
import { QUARTERS, withTx, type Db, type Quarter } from './tx'

async function read(db: Db, sql: string, params: unknown[]) {
  const client = (await db.pool.connect()) as unknown as PoolClient
  try { return (await client.query(sql, params)).rows } finally { client.release() }
}

export async function emptySquares(db: Db, seasonId: number): Promise<Record<Quarter, number>> {
  const rows = await read(db, `select b.quarter, 100 - count(s.board_id)::int as empty
       from boards b left join squares s on s.board_id = b.id
      where b.season_id = $1 group by b.quarter`, [seasonId])
  const out = Object.fromEntries(QUARTERS.map((q) => [q, 100])) as Record<Quarter, number>
  for (const r of rows as { quarter: Quarter; empty: number }[]) out[r.quarter] = r.empty
  return out
}

// One-time, atomic. The FOR UPDATE row lock conflicts with the FOR SHARE that claims take,
// so a claim either commits before the lock or sees locked_at and fails LOCKED.
export async function lockGame(
  db: Db, seasonId: number, actor: 'admin' | 'system',
): Promise<{ lockedAt: Date; alreadyLocked: boolean }> {
  return withTx(db, async (c) => {
    const { rows } = await c.query(`select locked_at from seasons where id = $1 for update`, [seasonId])
    if (!rows[0]) throw new GameError('NOT_FOUND', 'Season not found')
    if (rows[0].locked_at) return { lockedAt: rows[0].locked_at as Date, alreadyLocked: true }
    const { rows: upd } = await c.query(`update seasons set locked_at = now() where id = $1 returning locked_at`, [seasonId])
    for (const q of QUARTERS) {
      await c.query(`update boards set row_numbers = $3, col_numbers = $4 where season_id = $1 and quarter = $2`,
        [seasonId, q, drawNumbers(), drawNumbers()])
    }
    await audit(c, { seasonId, actor, action: 'lock' })
    return { lockedAt: upd[0].locked_at as Date, alreadyLocked: false }
  })
}

/**
 * Auto-lock fires this many minutes BEFORE kickoff: some trivia questions (coin toss, anthem length)
 * settle before the game starts, so answers must be frozen by then.
 */
export const AUTO_LOCK_LEAD_MINUTES = 30

export async function autoLockDue(db: Db, now: Date): Promise<number[]> {
  const rows = await read(db,
    `select id from seasons
      where autolock_enabled and locked_at is null and kickoff_at - make_interval(mins => $2) <= $1
      order by id`, [now, AUTO_LOCK_LEAD_MINUTES])
  return (rows as { id: string | number }[]).map((r) => Number(r.id))
}

/** Locks every due season; one failing season is logged and does not stop the others. */
export async function runAutoLock(db: Db, now: Date): Promise<void> {
  for (const id of await autoLockDue(db, now)) {
    try {
      await lockGame(db, id, 'system')
    } catch (err) {
      const e = err as { message?: unknown }
      console.error(`auto-lock: season ${id} failed`, String(e?.message ?? err))
    }
  }
}
