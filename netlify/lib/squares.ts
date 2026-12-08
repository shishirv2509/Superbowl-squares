import type { PoolClient } from 'pg'
import { GameError } from './errors'
import { QUARTERS, withTx, type Db, type Quarter } from './tx'

function validateCell(quarter: Quarter, row: number, col: number): void {
  if (!QUARTERS.includes(quarter)) throw new GameError('INVALID', 'Unknown quarter')
  for (const n of [row, col]) {
    if (!Number.isInteger(n) || n < 0 || n > 9) throw new GameError('INVALID', 'Row and column must be integers 0-9')
  }
}

// Shared by claim and release. Share-locks the season row so the lock service's
// FOR UPDATE can never interleave with a claim, then rejects if already locked.
async function enter(c: PoolClient, playerId: number, quarter: Quarter) {
  const { rows: found } = await c.query(`select season_id from players where id = $1`, [playerId])
  if (!found[0]) throw new GameError('NOT_FOUND', 'Player not found')
  const seasonId = found[0].season_id
  const { rows: seasons } = await c.query(
    `select locked_at, squares_per_player from seasons where id = $1 for share`, [seasonId])
  if (!seasons[0]) throw new GameError('NOT_FOUND', 'Season not found')
  if (seasons[0].locked_at) throw new GameError('LOCKED', 'Board is locked')
  const { rows: boards } = await c.query(
    `select id from boards where season_id = $1 and quarter = $2`, [seasonId, quarter])
  if (!boards[0]) throw new GameError('NOT_FOUND', 'Board not found')
  return { boardId: boards[0].id as number, cap: seasons[0].squares_per_player as number }
}

export async function claimSquare(db: Db, playerId: number, quarter: Quarter, row: number, col: number): Promise<void> {
  validateCell(quarter, row, col)
  await withTx(db, async (c) => {
    const { boardId, cap } = await enter(c, playerId, quarter)
    // Serialize this player's claims so the count-then-insert below cannot race.
    const { rows: me } = await c.query(`select id from players where id = $1 for update`, [playerId])
    if (!me[0]) throw new GameError('NOT_FOUND', 'Player not found')
    const { rows: n } = await c.query(
      `select count(*)::int as n from squares where board_id = $1 and player_id = $2`, [boardId, playerId])
    if (n[0].n >= cap) throw new GameError('CAP', 'Square limit reached')
    // ON CONFLICT avoids a failed INSERT aborting the transaction.
    const { rowCount } = await c.query(
      `insert into squares (board_id, row_idx, col_idx, player_id) values ($1, $2, $3, $4)
       on conflict (board_id, row_idx, col_idx) do nothing`, [boardId, row, col, playerId])
    if (!rowCount) throw new GameError('TAKEN', 'Square already taken')
  })
}

export async function releaseSquare(db: Db, playerId: number, quarter: Quarter, row: number, col: number): Promise<void> {
  validateCell(quarter, row, col)
  await withTx(db, async (c) => {
    const { boardId } = await enter(c, playerId, quarter)
    const { rows } = await c.query(
      `select player_id from squares where board_id = $1 and row_idx = $2 and col_idx = $3 for update`,
      [boardId, row, col])
    if (!rows[0]) throw new GameError('NOT_FOUND', 'Square is not claimed')
    if (Number(rows[0].player_id) !== playerId) throw new GameError('FORBIDDEN', 'Not your square')
    await c.query(`delete from squares where board_id = $1 and row_idx = $2 and col_idx = $3`, [boardId, row, col])
  })
}
