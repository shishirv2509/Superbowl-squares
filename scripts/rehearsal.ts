// End-to-end rehearsal of one game, run against the in-memory test database with the REAL service
// functions and a fake score feed that replays a recorded ESPN fixture quarter by quarter.
//
//   npx tsx scripts/rehearsal.ts [final|overtime] [--random]
//
// By default the drawn numbers are pinned (and claims chosen to hit them) so the output is identical every run;
// --random keeps the real random draw.
//
// Nothing here touches a real database or the network. `runRehearsal()` returns structured results
// (tests/rehearsal.test.ts asserts on them); the CLI wrapper at the bottom only prints them.
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Pool } from 'pg'
import { runTick } from '../netlify/functions/tick'
import { lockGame } from '../netlify/lib/lock'
import { quarterResults, type QuarterResult } from '../netlify/lib/scores'
import { parseScoreboard } from '../netlify/lib/scorefeed/espn'
import type { FeedSnapshot, ScoreFeed } from '../netlify/lib/scorefeed/types'
import { addPlayer, createSeason, setPaid } from '../netlify/lib/seasons'
import { claimSquare } from '../netlify/lib/squares'
import { QUARTERS, type Db, type Quarter } from '../netlify/lib/tx'
import { drawQuestions, leaderboard, saveAnswer, seedPool, setCorrect } from '../netlify/lib/trivia'
import { makeTestDb } from '../tests/helpers/testdb'

export type Claim = { player: string; quarter: Quarter; row: number; col: number }
export type Flag = {
  kind: 'unpaid_winner' | 'rolled_over' | 'final_unclaimed' | 'trivia_unpaid' | 'trivia_tie'
  quarter?: Quarter | 'TRIVIA'
  detail: string
}
export type RehearsalOptions = {
  /** Which recorded fixture to replay (tests/fixtures/espn-<fixture>.json). Default 'final'. */
  fixture?: string
  /**
   * Row/column numbers to pin after lockGame has run (scripts/test only; the production lock code is untouched).
   * Default: PINNED_DRAWS, so every run prints the same output. Pass null to keep the real random draw.
   */
  draws?: Record<Quarter, { rows: number[]; cols: number[] }> | null
  /** Squares to claim (row/col are positions on the board, 0-9). Default: a simple spread for every player. */
  claims?: Claim[]
  /** Players who have NOT paid. Default ['Bob']. */
  unpaid?: string[]
}
export type RehearsalResult = {
  seasonId: number
  fixture: string
  players: { name: string; paid: boolean }[]
  /** Numbers drawn at lock, per quarter. */
  numbers: Record<Quarter, { rows: number[]; cols: number[] }>
  /** Each replay step: what the feed said and which quarters were newly recorded. */
  steps: { label: string; changedQuarters: Quarter[] }[]
  /** Stored scores after the replay (team A = rows, team B = columns). */
  scores: Partial<Record<Quarter, { a: number; b: number; source: string }>>
  quarters: QuarterResult[]
  trivia: { id: number; name: string; points: number; rank: number; winner: boolean }[]
  flags: Flag[]
}

const TEAM_A = { key: 'KC', name: 'Kansas City Chiefs', abbr: 'KC', color: '#e31837', color2: '#ffb81c', logoKey: null }
const TEAM_B = { key: 'LAR', name: 'Los Angeles Rams', abbr: 'LAR', color: '#003594', color2: '#ffa300', logoKey: null }
const PAYOUTS = { Q1: 10000, Q2: 20000, Q3: 10000, FINAL: 40000, TRIVIA: 20000 }
const KICKOFF = new Date('2027-02-14T23:30:00Z')
const NAMES = ['Ann', 'Bob', 'Cy', 'Di']

/** Fixed numbers for the deterministic CLI/runbook run. Winning squares with these (fixture 'final'): Q1 (1,2), Q2 (1,2), Q3 (2,4), FINAL (0,3). */
export const PINNED_DRAWS: Record<Quarter, { rows: number[]; cols: number[] }> = {
  Q1: { rows: [4, 0, 7, 2, 9, 1, 8, 3, 6, 5], cols: [6, 2, 0, 9, 4, 1, 7, 3, 8, 5] },
  Q2: { rows: [1, 9, 3, 5, 7, 0, 2, 8, 4, 6], cols: [8, 5, 7, 1, 0, 3, 9, 2, 6, 4] },
  Q3: { rows: [2, 6, 9, 0, 3, 8, 5, 1, 7, 4], cols: [9, 4, 1, 6, 0, 5, 3, 7, 2, 8] },
  FINAL: { rows: [7, 3, 0, 8, 1, 4, 9, 6, 2, 5], cols: [5, 8, 2, 0, 7, 9, 4, 1, 6, 3] },
}
/** Claims that hit the pinned winners: Ann Q1, nobody Q2 (Di holds the neighbour), Bob Q3, Cy FINAL. */
export const PINNED_CLAIMS: Claim[] = [
  { player: 'Ann', quarter: 'Q1', row: 1, col: 2 },
  { player: 'Di', quarter: 'Q2', row: 1, col: 3 },
  { player: 'Bob', quarter: 'Q3', row: 2, col: 4 },
  { player: 'Cy', quarter: 'FINAL', row: 0, col: 3 },
  { player: 'Di', quarter: 'Q1', row: 9, col: 9 },
]

export const defaultClaims = (): Claim[] =>
  QUARTERS.flatMap((quarter) => NAMES.flatMap((player, i) => [0, 1, 2].map((col) => ({ player, quarter, row: i, col }))))

function fixtureSnapshots(fixture: string): { label: string; snap: FeedSnapshot }[] {
  const path = fileURLToPath(new URL(`../tests/fixtures/espn-${fixture}.json`, import.meta.url))
  const full = parseScoreboard(JSON.parse(readFileSync(path, 'utf8')), TEAM_A.key, TEAM_B.key)
  if (!full || full.status !== 'final') throw new Error(`fixture ${fixture} is not a final game for ${TEAM_A.key} vs ${TEAM_B.key}`)
  const steps: { label: string; snap: FeedSnapshot }[] = [
    { label: 'pre-game', snap: { status: 'pre', period: 0, periods: [] } },
    { label: 'Q1 in progress', snap: { status: 'in', period: 1, periods: full.periods.slice(0, 1) } },
  ]
  for (const n of [1, 2, 3]) {
    steps.push({ label: `end of Q${n}`, snap: { status: 'in', period: n, periodEnded: true, periods: full.periods.slice(0, n) } })
  }
  steps.push({ label: 'final', snap: full })
  return steps
}

export async function runRehearsal(opts: RehearsalOptions = {}): Promise<RehearsalResult> {
  const fixture = opts.fixture ?? 'final'
  const draws = opts.draws === undefined ? PINNED_DRAWS : opts.draws
  const unpaid = new Set(opts.unpaid ?? ['Bob'])
  const t = await makeTestDb()
  try {
    const db: Db = t.db
    const pool = t.db.pool as unknown as Pool
    const { id: seasonId } = await createSeason(db, {
      name: 'Rehearsal', teamA: TEAM_A, teamB: TEAM_B, kickoffAt: KICKOFF, squaresPerPlayer: 3,
      buyInCents: 25000, payoutCents: PAYOUTS, autolockEnabled: false,
    })
    await seedPool(db, KICKOFF.getUTCFullYear())
    const ids = new Map<string, number>()
    for (const name of NAMES) {
      ids.set(name, (await addPlayer(db, seasonId, name)).id)
      if (!unpaid.has(name)) await setPaid(db, seasonId, ids.get(name)!, true)
    }

    // Trivia: draw 20 scored questions + 1 numeric tie-break, then answer.
    await drawQuestions(db, seasonId)
    const { rows: qs } = await pool.query(
      `select id, kind, options, is_tiebreak from season_questions where season_id = $1 order by position`, [seasonId])
    const right = (q: { kind: string; options: { key: string }[] | null }) => (q.kind === 'mc' ? q.options![0].key : 'over')
    const wrong = (q: { kind: string; options: { key: string }[] | null }) => (q.kind === 'mc' ? q.options![1].key : 'under')
    const nCorrect: Record<string, number> = { Ann: 20, Bob: 18, Cy: 20, Di: 10 }
    const tiebreak: Record<string, string> = { Ann: '49', Bob: '55', Cy: '53', Di: '40' }
    for (const name of NAMES) {
      let scored = 0
      for (const q of qs) {
        if (q.is_tiebreak) { await saveAnswer(db, ids.get(name)!, Number(q.id), tiebreak[name]); continue }
        await saveAnswer(db, ids.get(name)!, Number(q.id), scored++ < nCorrect[name] ? right(q) : wrong(q))
      }
    }

    // Squares, then lock (draws the numbers).
    for (const c of opts.claims ?? (draws ? PINNED_CLAIMS : defaultClaims())) {
      const id = ids.get(c.player)
      if (id === undefined) throw new Error(`unknown player ${c.player}`)
      await claimSquare(db, id, c.quarter, c.row, c.col)
    }
    await lockGame(db, seasonId, 'admin')
    if (draws) {
      // Rehearsal only: replace the random numbers before any score exists so output is reproducible.
      for (const q of QUARTERS) {
        await pool.query(`update boards set row_numbers = $3, col_numbers = $4 where season_id = $1 and quarter = $2`,
          [seasonId, q, draws[q].rows, draws[q].cols])
      }
    }
    const numbers = {} as RehearsalResult['numbers']
    const { rows: boards } = await pool.query(`select quarter, row_numbers, col_numbers from boards where season_id = $1`, [seasonId])
    for (const b of boards) numbers[b.quarter as Quarter] = { rows: b.row_numbers, cols: b.col_numbers }

    // Replay the feed through the real tick, one snapshot at a time.
    let current: FeedSnapshot | null = null
    const feed: ScoreFeed = {
      getSnapshot: async (a, b) => (a === TEAM_A.key && b === TEAM_B.key ? current : null),
    }
    const now = new Date(KICKOFF.getTime() + 10 * 60_000)
    const steps: RehearsalResult['steps'] = []
    for (const step of fixtureSnapshots(fixture)) {
      current = step.snap
      const before = await storedQuarters(pool, seasonId)
      await runTick(db, now, feed)
      const after = await storedQuarters(pool, seasonId)
      steps.push({ label: step.label, changedQuarters: QUARTERS.filter((q) => after[q] && !before[q]) })
    }
    const scoreRows = (await pool.query(`select quarter, team_a, team_b, source from scores where season_id = $1`, [seasonId])).rows
    const scores: RehearsalResult['scores'] = {}
    for (const r of scoreRows) scores[r.quarter as Quarter] = { a: r.team_a, b: r.team_b, source: r.source }

    // Trivia answers come in after the game: correct = what the "right" answers above were.
    for (const q of qs) await setCorrect(db, seasonId, Number(q.id), q.is_tiebreak ? '50' : right(q))

    const quarters = await quarterResults(db, seasonId)
    const trivia = await leaderboard(db, seasonId)
    const paid = new Map((await pool.query(`select name, paid from players where season_id = $1`, [seasonId])).rows.map((r) => [r.name as string, r.paid as boolean]))
    const flags = flagPayouts(quarters, trivia, paid)
    return {
      seasonId, fixture, players: NAMES.map((name) => ({ name, paid: !!paid.get(name) })),
      numbers, steps, scores, quarters, trivia, flags,
    }
  } finally {
    await t.stop()
  }
}

async function storedQuarters(pool: Pool, seasonId: number): Promise<Partial<Record<Quarter, true>>> {
  const { rows } = await pool.query(`select quarter from scores where season_id = $1`, [seasonId])
  return Object.fromEntries(rows.map((r) => [r.quarter, true]))
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`

function flagPayouts(
  quarters: QuarterResult[], trivia: RehearsalResult['trivia'], paid: Map<string, boolean>,
): Flag[] {
  const flags: Flag[] = []
  for (const r of quarters) {
    if (!r.complete) continue
    if (r.unpaidWinner) {
      flags.push({ kind: 'unpaid_winner', quarter: r.quarter, detail: `${r.quarter}: ${r.winnerName} won ${dollars(r.amount)} but has not paid the buy-in` })
    } else if (r.needsAdminDecision) {
      flags.push({ kind: 'final_unclaimed', quarter: r.quarter, detail: `${r.quarter}: nobody holds the winning square; admin must decide who gets ${dollars(r.amount)}` })
    } else if (r.winnerPlayerId === null) {
      flags.push({ kind: 'rolled_over', quarter: r.quarter, detail: `${r.quarter}: nobody holds the winning square; ${dollars(PAYOUTS[r.quarter] + r.rolledIn)} rolls into the next quarter` })
    }
  }
  const winners = trivia.filter((p) => p.winner)
  if (winners.length > 1) {
    flags.push({ kind: 'trivia_tie', quarter: 'TRIVIA', detail: `TRIVIA: ${winners.map((w) => w.name).join(' and ')} are tied; admin must decide the split` })
  }
  for (const w of winners) {
    if (!paid.get(w.name)) flags.push({ kind: 'trivia_unpaid', quarter: 'TRIVIA', detail: `TRIVIA: ${w.name} won the trivia prize but has not paid the buy-in` })
  }
  return flags
}

function print(r: RehearsalResult): void {
  const line = (s = '') => console.log(s)
  line(`Rehearsal: ${TEAM_A.abbr} (rows) vs ${TEAM_B.abbr} (columns), fixture "${r.fixture}", season ${r.seasonId}`)
  line(`Players: ${r.players.map((p) => `${p.name}${p.paid ? '' : ' (unpaid)'}`).join(', ')}`)
  line('\nFeed replay')
  for (const s of r.steps) line(`  ${s.label.padEnd(16)} newly recorded: ${s.changedQuarters.join(', ') || '-'}`)
  line('\nQuarter results')
  for (const q of r.quarters) {
    const sc = r.scores[q.quarter]
    const score = sc ? `${TEAM_A.abbr} ${sc.a} - ${TEAM_B.abbr} ${sc.b}` : 'no score yet'
    const who = !q.complete ? 'pending'
      : q.winnerName ? `${q.winnerName} wins ${dollars(q.amount)}${q.rolledIn ? ` (includes ${dollars(q.rolledIn)} rolled in)` : ''}`
      : q.quarter === 'FINAL' ? `no winner; ${dollars(q.amount)} awaits an admin decision` : 'no winner; prize rolls forward'
    line(`  ${q.quarter.padEnd(5)} ${score.padEnd(16)} ${who}`)
  }
  line('\nTrivia ranking')
  for (const p of r.trivia) line(`  ${p.rank}. ${p.name.padEnd(4)} ${String(p.points).padStart(2)} pts${p.winner ? '  <- winner' : ''}`)
  line('\nFlagged for the admin')
  if (!r.flags.length) line('  (none)')
  for (const f of r.flags) line(`  [${f.kind}] ${f.detail}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const random = args.includes('--random')
  const fixture = args.find((a) => !a.startsWith('--'))
  runRehearsal({ fixture, draws: random ? null : undefined }).then(
    (r) => { print(r); process.exit(0) },
    (e) => { console.error(e); process.exit(1) },
  )
}
