import type { PoolClient } from 'pg'
import { GameError } from './errors'
import { emptySquares } from './lock'
import { suggestAnswer, type AutoKey, type SuggestScores } from './rules/trivia'
import { safeTheme, type TeamTheme } from './rules/theme'
import { quarterResults } from './scores'
import { seasonWarnings, type Team } from './seasons'
import { leaderboard } from './trivia'
import { QUARTERS, type Db, type Quarter } from './tx'

type Q = PoolClient['query']
type ByQuarter<T> = Record<Quarter, T>

export type PublicTeam = { name: string; abbr: string; color: string; color2: string; logoUrl: string | null }
export type SeasonInfo = {
  id: number; name: string; teamA: PublicTeam; teamB: PublicTeam; theme: { a: TeamTheme; b: TeamTheme }
  kickoffAt: string; squaresPerPlayer: number; locked: boolean; lockedAt: string | null
}
export type Square = { row: number; col: number; playerName: string }
export type Board<S> = { squares: S[]; rowNumbers: number[] | null; colNumbers: number[] | null }
export type Question = {
  id: number; position: number; kind: 'mc' | 'ou' | 'num'; prompt: string; options: unknown[] | null
  line: number | null; isTiebreak: boolean; voided: boolean
  answers?: { playerName: string; value: string }[]; correct?: string
}
export type LeaderRow = { id: number; name: string; points: number; rank: number; winner: boolean }
export type AuditView = { at: string; actor: string; action: string; subject: string | null; old: unknown; new: unknown }
export type PlayerResult = { quarter: Quarter; complete: boolean; winnerName: string | null; amount: number; rolledIn: number }
export type Payouts = {
  pot: number; buyIn: number; perQuarter: ByQuarter<number>; triviaPrize: number; payoutTotal: number; addsUp: boolean
}
export type Score = { a: number; b: number }

export type PlayerView = {
  season: SeasonInfo
  me: { id: number; name: string }
  boards: ByQuarter<Board<Square & { mine: boolean }>>
  mine: ByQuarter<{ row: number; col: number }[]>
  remaining: ByQuarter<number>
  trivia: {
    questions: (Question & { myAnswer: string | null })[]
    leaderboard: LeaderRow[] | null; triviaComplete: boolean; prize: number
  }
  results: PlayerResult[]
  scores: ByQuarter<Score | null>
  payouts: Payouts
  audit?: AuditView[]
}

export type AdminView = {
  season: SeasonInfo & { teams: { A: Team; B: Team }; buyInCents: number; payoutCents: Record<string, number>; autolockEnabled: boolean }
  boards: ByQuarter<Board<Square & { playerId: number }>>
  players: { id: number; name: string; token: string; link: string; paid: boolean; squareCounts: ByQuarter<number> }[]
  trivia: {
    questions: (Question & { autoKey: string | null; suggested: string | null })[]
    leaderboard: LeaderRow[] | null; triviaComplete: boolean; prize: number; unpaidWinner: boolean
    needsAdminDecision: boolean; decided: boolean
  }
  pool: { id: number; kind: string; prompt: string; options: unknown[] | null; line: number | null }[]
  unresolvedQuestions: { id: number; position: number; prompt: string }[]
  results: (PlayerResult & { waitingFor: Quarter | null; winnerPlayerId: number | null; unpaidWinner: boolean; needsAdminDecision: boolean; decided: boolean })[]
  scores: ByQuarter<(Score & { source: string }) | null>
  payouts: Payouts
  emptySquares: ByQuarter<number>
  warnings: string[]
  decisions: { id: number; quarter: string; note: string | null; at: string }[]
  audit: AuditView[]
}

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString())
const num = (v: unknown): number | null => (v == null ? null : Number(v))
const byQuarter = <T>(f: (q: Quarter) => T) => Object.fromEntries(QUARTERS.map((q) => [q, f(q)])) as ByQuarter<T>
const TOKEN_LIKE = /^[0-9a-f]{32}$/i

/**
 * Run every read of one view inside a single REPEATABLE READ, READ ONLY transaction so the view is
 * one consistent snapshot. The services take a Db, so they get a stand-in whose pool hands back this
 * same connection (release is a no-op; the real connection is released here).
 */
async function snapshot<T>(db: Db, fn: (query: Q, sdb: Db) => Promise<T>): Promise<T> {
  const client = (await db.pool.connect()) as unknown as PoolClient
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const query = client.query.bind(client) as Q
    const conn = { query, release() {} }
    const sdb = { pool: { connect: async () => conn, query } } as unknown as Db
    const out = await fn(query, sdb)
    await client.query('COMMIT')
    return out
  } catch (err) {
    try { await client.query('ROLLBACK') } catch { /* keep original error */ }
    throw err
  } finally {
    client.release()
  }
}

/**
 * Spec §14: players see admin actions that affect results or membership. Paid flags and payout
 * decisions are admin-only, so they are left out, and `paid` is stripped from what remains.
 */
const PLAYER_AUDIT_ACTIONS = new Set([
  'score_manual', 'score_corrected', 'trivia.correct', 'trivia.void', 'lock',
  'player.add', 'player.remove', 'player.reissue_token',
])
function withoutPaid(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutPaid)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'paid').map(([k, x]) => [k, withoutPaid(x)]))
  return v
}
const playerAudit = (log: AuditView[]): AuditView[] =>
  log.filter((e) => PLAYER_AUDIT_ACTIONS.has(e.action)).map((e) => ({ ...e, old: withoutPaid(e.old), new: withoutPaid(e.new) }))

/** Defence in depth: never let anything shaped like a player token through in audit values. */
function redact(v: unknown): unknown {
  if (typeof v === 'string') return TOKEN_LIKE.test(v) ? '[redacted]' : v
  if (Array.isArray(v)) return v.map(redact)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x)]))
  return v
}

const publicTeam = (t: Team): PublicTeam => ({
  name: t.name, abbr: t.abbr, color: t.color, color2: t.color2, logoUrl: t.logoKey ? `/api/logo/${t.key}` : null,
})

/** Everything both views share, read inside one snapshot. */
async function common(query: Q, sdb: Db, seasonId: number) {
  const { rows: [s] } = await query(`select * from seasons where id = $1`, [seasonId])
  if (!s) throw new GameError('NOT_FOUND', 'Season not found')
  const locked = s.locked_at != null
  const teamA = s.team_a as Team, teamB = s.team_b as Team
  const season: SeasonInfo = {
    id: Number(s.id), name: s.name, teamA: publicTeam(teamA), teamB: publicTeam(teamB), theme: safeTheme(teamA, teamB),
    kickoffAt: iso(s.kickoff_at)!, squaresPerPlayer: Number(s.squares_per_player), locked, lockedAt: iso(s.locked_at),
  }
  const players = (await query(`select id, name, token, paid from players where season_id = $1 order by id`, [seasonId])).rows
  const boards = (await query(`select id, quarter, row_numbers, col_numbers from boards where season_id = $1`, [seasonId])).rows
  const squares = (await query(
    `select b.quarter, s.row_idx, s.col_idx, s.player_id, p.name from squares s
       join boards b on b.id = s.board_id join players p on p.id = s.player_id
      where b.season_id = $1 order by b.quarter, s.row_idx, s.col_idx`, [seasonId])).rows
  const questions = (await query(`select * from season_questions where season_id = $1 order by position`, [seasonId])).rows
  const answers = (await query(
    `select a.season_question_id, a.player_id, a.value, p.name from answers a
       join season_questions q on q.id = a.season_question_id join players p on p.id = a.player_id
      where q.season_id = $1 order by p.id`, [seasonId])).rows
  const scoreRows = (await query(`select quarter, team_a, team_b, source from scores where season_id = $1`, [seasonId])).rows
  const results = await quarterResults(sdb, seasonId)

  const triviaComplete = questions.length > 0 && questions.every((q) => q.voided || q.correct != null)
  // Before the lock the leaderboard would leak others' answers (via points); without every result
  // resolved, everyone tied at the top would show as a winner.
  const board = locked
    ? (await leaderboard(sdb, seasonId)).map((r) => ({ id: r.id, name: r.name, points: r.points, rank: r.rank, winner: triviaComplete && r.winner }))
    : null
  // Players only see results after the lock (some questions settle before kickoff, e.g. the coin
  // toss); the admin always does.
  const question = (q: Record<string, any>, forAdmin = false): Question => {
    const out: Question = {
      id: Number(q.id), position: q.position, kind: q.kind, prompt: q.prompt, options: q.options ?? null,
      line: num(q.line), isTiebreak: q.is_tiebreak, voided: q.voided,
    }
    if (locked) {
      out.answers = answers.filter((a) => String(a.season_question_id) === String(q.id)).map((a) => ({ playerName: a.name, value: a.value }))
    }
    if (q.correct != null && (locked || forAdmin)) out.correct = q.correct
    return out
  }
  const pc = s.payout_cents as Record<string, number>
  const perQuarter = byQuarter((q) => Number(pc[q] ?? 0))
  const buyIn = Number(s.buy_in_cents)
  const triviaPrize = Number(pc.TRIVIA ?? 0)
  const payoutTotal = QUARTERS.reduce((t, q) => t + perQuarter[q], triviaPrize)
  const pot = buyIn * players.length
  const payouts: Payouts = { pot, buyIn, perQuarter, triviaPrize, payoutTotal, addsUp: pot === payoutTotal }
  const audit = async (): Promise<AuditView[]> =>
    (await query(`select at, actor, action, subject, old, new from audit_log where season_id = $1 order by id`, [seasonId])).rows
      .map((r) => ({ at: iso(r.at)!, actor: r.actor, action: r.action, subject: r.subject, old: redact(r.old), new: redact(r.new) }))
  const scoreOf = (q: Quarter) => scoreRows.find((r) => r.quarter === q)
  const boardOf = (q: Quarter) => boards.find((b) => b.quarter === q)
  const numbers = (q: Quarter) => ({
    rowNumbers: locked ? (boardOf(q)?.row_numbers ?? null) : null,
    colNumbers: locked ? (boardOf(q)?.col_numbers ?? null) : null,
  })
  return {
    s, season, locked, teamA, teamB, players, squares, questions, question, results, triviaComplete,
    leaderboard: board, payouts, audit, scoreOf, numbers,
    prize: triviaPrize,
    playerResult: (r: (typeof results)[number]): PlayerResult =>
      ({ quarter: r.quarter, complete: r.complete, winnerName: r.winnerName, amount: r.amount, rolledIn: r.rolledIn }),
  }
}

export async function playerView(db: Db, playerId: number): Promise<PlayerView> {
  return snapshot(db, async (query, sdb) => {
    const { rows: [me] } = await query(`select id, season_id, name from players where id = $1`, [playerId])
    if (!me) throw new GameError('NOT_FOUND', 'Player not found')
    const c = await common(query, sdb, Number(me.season_id))
    const myId = String(me.id)
    const mineOf = (q: Quarter) => c.squares.filter((x) => x.quarter === q && String(x.player_id) === myId)
    const myAnswers = (await query(`select season_question_id, value from answers where player_id = $1`, [playerId])).rows
    const view: PlayerView = {
      season: c.season,
      me: { id: Number(me.id), name: me.name },
      boards: byQuarter((q) => ({
        squares: c.squares.filter((x) => x.quarter === q)
          .map((x) => ({ row: x.row_idx, col: x.col_idx, playerName: x.name, mine: String(x.player_id) === myId })),
        ...c.numbers(q),
      })),
      mine: byQuarter((q) => mineOf(q).map((x) => ({ row: x.row_idx, col: x.col_idx }))),
      remaining: byQuarter((q) => Math.max(0, c.season.squaresPerPlayer - mineOf(q).length)),
      trivia: {
        questions: c.questions.map((q) => ({
          ...c.question(q),
          myAnswer: myAnswers.find((a) => String(a.season_question_id) === String(q.id))?.value ?? null,
        })),
        leaderboard: c.leaderboard, triviaComplete: c.triviaComplete, prize: c.prize,
      },
      results: c.results.map(c.playerResult),
      scores: byQuarter((q) => { const r = c.scoreOf(q); return r ? { a: r.team_a, b: r.team_b } : null }),
      payouts: c.payouts,
    }
    if (c.locked) view.audit = playerAudit(await c.audit())
    return view
  })
}

export async function adminView(db: Db, seasonId: number): Promise<AdminView> {
  return snapshot(db, async (query, sdb) => {
    const c = await common(query, sdb, seasonId)
    // A decision only settles a quarter if it was made after that quarter's current score; a later
    // score change (feed correction or manual edit) reopens it. Compared in SQL (microseconds).
    const decisionRows = (await query(
      `select d.id, d.quarter, d.note, d.at, (s.updated_at is not null and d.at <= s.updated_at) as stale
         from payout_decisions d left join scores s on s.season_id = d.season_id and s.quarter = d.quarter
        where d.season_id = $1 order by d.id`, [seasonId])).rows
    const decisions = decisionRows.map((d) => ({ id: Number(d.id), quarter: d.quarter, note: d.note, at: iso(d.at)! }))
    const year = new Date(c.s.kickoff_at).getUTCFullYear()
    const pool = (await query(`select id, kind, prompt, options, line from question_pool where year = $1 order by id`, [year])).rows
      .map((p) => ({ id: Number(p.id), kind: p.kind, prompt: p.prompt, options: p.options ?? null, line: num(p.line) }))
    const suggestScores: SuggestScores = {}
    for (const q of QUARTERS) { const r = c.scoreOf(q); if (r) suggestScores[q] = { a: r.team_a, b: r.team_b } }
    const paid = new Map(c.players.map((p) => [String(p.id), p.paid as boolean]))
    const unpaidTrivia = c.triviaComplete && !!c.leaderboard?.some((r) => r.winner && !paid.get(String(r.id)))
    const triviaDecided = decisions.some((d) => d.quarter === 'TRIVIA')
    return {
      season: {
        ...c.season, teams: { A: c.teamA, B: c.teamB }, buyInCents: Number(c.s.buy_in_cents),
        payoutCents: c.s.payout_cents, autolockEnabled: c.s.autolock_enabled,
      },
      boards: byQuarter((q) => ({
        squares: c.squares.filter((x) => x.quarter === q)
          .map((x) => ({ row: x.row_idx, col: x.col_idx, playerName: x.name, playerId: Number(x.player_id) })),
        ...c.numbers(q),
      })),
      players: c.players.map((p) => ({
        id: Number(p.id), name: p.name, token: p.token, link: `/p/${p.token}`, paid: p.paid,
        squareCounts: byQuarter((q) => c.squares.filter((x) => x.quarter === q && String(x.player_id) === String(p.id)).length),
      })),
      trivia: {
        questions: c.questions.map((q) => ({
          ...c.question(q, true), autoKey: q.auto_key ?? null,
          suggested: q.auto_key
            ? suggestAnswer({ auto_key: q.auto_key as AutoKey, line: num(q.line) ?? undefined, options: q.options ?? undefined }, suggestScores)
            : null,
        })),
        leaderboard: c.leaderboard, triviaComplete: c.triviaComplete, prize: c.prize, unpaidWinner: unpaidTrivia,
        needsAdminDecision: unpaidTrivia && !triviaDecided, decided: triviaDecided,
      },
      pool,
      unresolvedQuestions: c.questions.filter((q) => !q.voided && q.correct == null)
        .map((q) => ({ id: Number(q.id), position: q.position, prompt: q.prompt })),
      // recordDecision does not clear the service's flag, so a recorded decision resolves it here.
      results: c.results.map((r) => {
        const decided = decisionRows.some((d) => d.quarter === r.quarter && !d.stale)
        return {
          ...c.playerResult(r), waitingFor: r.waitingFor, winnerPlayerId: r.winnerPlayerId, unpaidWinner: r.unpaidWinner,
          needsAdminDecision: (r.needsAdminDecision || r.unpaidWinner) && !decided, decided,
        }
      }),
      scores: byQuarter((q) => { const r = c.scoreOf(q); return r ? { a: r.team_a, b: r.team_b, source: r.source } : null }),
      payouts: c.payouts,
      emptySquares: await emptySquares(sdb, seasonId),
      warnings: await seasonWarnings(sdb, seasonId),
      decisions,
      audit: await c.audit(),
    }
  })
}

export async function listSeasons(db: Db): Promise<{ id: number; name: string; locked: boolean }[]> {
  return snapshot(db, async (query) =>
    (await query(`select id, name, locked_at from seasons order by id desc`)).rows
      .map((r) => ({ id: Number(r.id), name: r.name, locked: r.locked_at != null })))
}

/** The two teams of a season and whether it is locked (for the logo route). */
export async function seasonTeams(db: Db, seasonId: number): Promise<{ A: Team; B: Team; locked: boolean }> {
  return snapshot(db, async (query) => {
    const { rows: [s] } = await query(`select team_a, team_b, locked_at from seasons where id = $1`, [seasonId])
    if (!s) throw new GameError('NOT_FOUND', 'Season not found')
    return { A: s.team_a, B: s.team_b, locked: s.locked_at != null }
  })
}
