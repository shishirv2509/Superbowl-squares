import type { PoolClient } from 'pg'
import { audit } from './audit'
import { GameError } from './errors'
import { computePayouts, winningSquare } from './rules/board'
import type { FeedSnapshot } from './scorefeed/types'
import { lockSeason } from './seasons'
import { QUARTERS, withTx, type Db, type Quarter } from './tx'

export type QuarterResult = {
  quarter: Quarter
  complete: boolean
  /** Set on a later quarter whose score is in while an earlier quarter (this one) is still open. */
  waitingFor: Quarter | null
  winnerPlayerId: number | null
  winnerName: string | null
  amount: number
  rolledIn: number
  unpaidWinner: boolean
  needsAdminDecision: boolean
}

type Score = { a: number; b: number }

/** Cumulative score after each period that is complete in this snapshot. */
function completedScores(snap: FeedSnapshot): Partial<Record<Quarter, Score>> {
  const out: Partial<Record<Quarter, Score>> = {}
  const cum = (n: number): Score => snap.periods.slice(0, n).reduce((s, p) => ({ a: s.a + p.a, b: s.b + p.b }), { a: 0, b: 0 })
  const done = (p: number) => snap.periods.length >= p && (snap.status === 'final' || snap.period > p || (snap.period === p && snap.periodEnded === true))
  if (done(1)) out.Q1 = cum(1)
  if (done(2)) out.Q2 = cum(2)
  if (done(3)) out.Q3 = cum(3)
  if (snap.status === 'final' && snap.periods.length >= 4) out.FINAL = cum(snap.periods.length)
  return out
}

async function storedScore(c: PoolClient, seasonId: number, quarter: Quarter) {
  const { rows } = await c.query(`select team_a, team_b, source from scores where season_id = $1 and quarter = $2`, [seasonId, quarter])
  return rows[0] as { team_a: number; team_b: number; source: 'feed' | 'manual' } | undefined
}

// The season row lock serialises writers for one season, so two ticks never interleave a
// read-then-write. The conditional ON CONFLICT upsert is the second guard: it can neither
// create a duplicate nor touch a manual row, whatever the lock does.
export async function recordFeedScores(db: Db, seasonId: number, snap: FeedSnapshot): Promise<{ changedQuarters: Quarter[] }> {
  return withTx(db, async (c) => {
    await lockSeason(c, seasonId)
    const scores = completedScores(snap)
    const changed: Quarter[] = []
    for (const q of QUARTERS) {
      const s = scores[q]
      if (!s) continue
      const before = await storedScore(c, seasonId, q)
      const { rowCount } = await c.query(
        `insert into scores (season_id, quarter, team_a, team_b, source) values ($1, $2, $3, $4, 'feed')
         on conflict (season_id, quarter) do update
           set team_a = excluded.team_a, team_b = excluded.team_b, updated_at = now()
           where scores.source = 'feed' and (scores.team_a, scores.team_b) is distinct from (excluded.team_a, excluded.team_b)`,
        [seasonId, q, s.a, s.b])
      if (!rowCount) continue
      changed.push(q)
      if (before) {
        await audit(c, {
          seasonId, actor: 'system', action: 'score_corrected', subject: q,
          old: { a: before.team_a, b: before.team_b }, new: s,
        })
      }
    }
    return { changedQuarters: changed }
  })
}

export async function setManualScore(db: Db, seasonId: number, quarter: Quarter, a: number, b: number): Promise<void> {
  if (!QUARTERS.includes(quarter)) throw new GameError('INVALID', 'Unknown quarter')
  for (const n of [a, b]) {
    if (!Number.isInteger(n) || n < 0) throw new GameError('INVALID', 'Scores must be non-negative whole numbers')
  }
  await withTx(db, async (c) => {
    await lockSeason(c, seasonId)
    const before = await storedScore(c, seasonId, quarter)
    await c.query(
      `insert into scores (season_id, quarter, team_a, team_b, source) values ($1, $2, $3, $4, 'manual')
       on conflict (season_id, quarter) do update
         set team_a = excluded.team_a, team_b = excluded.team_b, source = 'manual', updated_at = now()`,
      [seasonId, quarter, a, b])
    await audit(c, {
      seasonId, actor: 'admin', action: 'score_manual', subject: quarter,
      old: before ? { a: before.team_a, b: before.team_b } : undefined, new: { a, b },
    })
  })
}

export async function quarterResults(db: Db, seasonId: number): Promise<QuarterResult[]> {
  const client = (await db.pool.connect()) as unknown as PoolClient
  try {
    const { rows: seasons } = await client.query(`select payout_cents from seasons where id = $1`, [seasonId])
    if (!seasons[0]) throw new GameError('NOT_FOUND', 'Season not found')
    const base = Object.fromEntries(QUARTERS.map((q) => [q, Number(seasons[0].payout_cents[q] ?? 0)])) as Record<Quarter, number>
    const { rows: scoreRows } = await client.query(`select quarter, team_a, team_b from scores where season_id = $1`, [seasonId])
    const { rows: boards } = await client.query(
      `select id, quarter, row_numbers, col_numbers from boards where season_id = $1`, [seasonId])
    const { rows: squares } = await client.query(
      `select s.board_id, s.row_idx, s.col_idx, p.id as player_id, p.name, p.paid
         from squares s join players p on p.id = s.player_id join boards b on b.id = s.board_id
        where b.season_id = $1`, [seasonId])

    const winners = {} as Record<Quarter, number | null>
    const info = new Map<Quarter, { name: string; paid: boolean }>()
    const complete = {} as Record<Quarter, boolean>
    for (const q of QUARTERS) {
      winners[q] = null
      const score = scoreRows.find((r) => r.quarter === q)
      const board = boards.find((b) => b.quarter === q)
      complete[q] = !!score && !!board && !!board.row_numbers && !!board.col_numbers
      if (!complete[q]) continue
      const { row, col } = winningSquare(score.team_a, score.team_b, board.row_numbers, board.col_numbers)
      const sq = squares.find((s) => String(s.board_id) === String(board.id) && s.row_idx === row && s.col_idx === col)
      if (sq) {
        winners[q] = Number(sq.player_id)
        info.set(q, { name: sq.name, paid: sq.paid })
      }
    }

    // Only the completed PREFIX (Q1 up to the first incomplete quarter) is settled. computePayouts rolls
    // every unclaimed quarter forward, so an incomplete quarter must never reach it: its money would
    // roll into a later quarter while still being shown as its own pending payout. A later quarter
    // whose score is already in (manual scores out of order) waits for the earlier one, with no
    // rolled-in money and no payout; everything recomputes once the earlier quarter completes.
    const firstOpen = QUARTERS.findIndex((q) => !complete[q])
    const prefix = firstOpen === -1 ? QUARTERS : QUARTERS.slice(0, firstOpen)
    // A payout line depends only on the quarters before it, so lines inside the prefix are exact.
    const lines = computePayouts({ base, winners })
    let carry = 0
    return QUARTERS.map((q, i): QuarterResult => {
      if (i < prefix.length) {
        const line = lines[i]
        carry = line.playerId === null ? base[q] + line.rolledIn : 0
        const w = info.get(q)
        return { quarter: q, complete: true, waitingFor: null, winnerPlayerId: line.playerId, winnerName: w?.name ?? null,
          amount: line.amount, rolledIn: line.rolledIn, unpaidWinner: !!w && !w.paid, needsAdminDecision: line.needsAdminDecision }
      }
      if (i === prefix.length) {
        // The first open quarter: its planned amount includes money rolled in from finished quarters.
        return { quarter: q, complete: false, waitingFor: null, winnerPlayerId: null, winnerName: null, amount: base[q] + carry,
          rolledIn: carry, unpaidWinner: false, needsAdminDecision: false }
      }
      return { quarter: q, complete: false, waitingFor: complete[q] ? QUARTERS[prefix.length] : null, winnerPlayerId: null,
        winnerName: null, amount: base[q], rolledIn: 0, unpaidWinner: false, needsAdminDecision: false }
    })
  } finally {
    client.release()
  }
}

/** A payout the admin can decide on: a quarter's, or the trivia prize (spec §13: unpaid trivia winner). */
export type DecisionSubject = Quarter | 'TRIVIA'

export async function recordDecision(db: Db, seasonId: number, quarter: DecisionSubject, note: string): Promise<void> {
  if (quarter !== 'TRIVIA' && !QUARTERS.includes(quarter)) throw new GameError('INVALID', 'Unknown quarter')
  await withTx(db, async (c) => {
    await lockSeason(c, seasonId)
    await c.query(`insert into payout_decisions (season_id, quarter, note) values ($1, $2, $3)`, [seasonId, quarter, note])
    await audit(c, { seasonId, actor: 'admin', action: 'payout_decision', subject: quarter, new: { note } })
  })
}
