import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { makeTestDb } from './helpers/testdb'
import { addPlayer, createSeason, reissueToken, removePlayer, setPaid } from '../netlify/lib/seasons'
import { claimSquare } from '../netlify/lib/squares'
import { lockGame } from '../netlify/lib/lock'
import { drawQuestions, seedPool, setCorrect, voidQuestion } from '../netlify/lib/trivia'
import { recordDecision, setManualScore } from '../netlify/lib/scores'
import { adminView, playerView } from '../netlify/lib/views'

let t: Awaited<ReturnType<typeof makeTestDb>>
const pool = () => t.db.pool as unknown as Pool
const team = (k: string, name: string, color: string) => ({ key: k, name, abbr: k, color, color2: '#ffffff', logoKey: null })

/** Every string anywhere in a JSON-able value (keys and values). */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v)
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out))
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); strings(x, out) }
  return out
}
const answerFor = (q: { kind: string; options: { key: string }[] | null }, i: number) =>
  q.kind === 'mc' ? q.options![i % q.options!.length].key : q.kind === 'ou' ? (i % 2 ? 'over' : 'under') : String(40 + i)

async function setup() {
  const { id } = await createSeason(t.db, {
    name: 'SB', teamA: team('SEA', 'Seahawks', '#002a5c'), teamB: team('NE', 'Patriots', '#c60c30'),
    kickoffAt: new Date('2027-02-14T23:30:00Z'), squaresPerPlayer: 5, buyInCents: 2000,
    payoutCents: { Q1: 1000, Q2: 2000, Q3: 1000, FINAL: 4000, TRIVIA: 2000 },
  })
  await seedPool(t.db, 2027)
  const ann = await addPlayer(t.db, id, 'Ann')
  const bob = await addPlayer(t.db, id, 'Bob')
  const cy = await addPlayer(t.db, id, 'Cy')
  const bobToken = (await reissueToken(t.db, id, bob.id)).token
  await drawQuestions(t.db, id)
  const qs = (await pool().query(`select id, kind, options, is_tiebreak from season_questions where season_id = $1 order by position`, [id])).rows
  // One bulk insert keeps the in-memory test fast; saveAnswer itself is covered in trivia.test.ts.
  const rows = qs.flatMap((q, i) => [[q.id, ann.id, answerFor(q, 0)], [q.id, bob.id, answerFor(q, 1 + i)]])
  await pool().query(
    `insert into answers (season_question_id, player_id, value) select * from unnest($1::bigint[], $2::bigint[], $3::text[])`,
    [rows.map((r) => r[0]), rows.map((r) => r[1]), rows.map((r) => r[2])])
  await claimSquare(t.db, ann.id, 'Q1', 0, 0)
  await claimSquare(t.db, bob.id, 'Q1', 0, 1)
  await claimSquare(t.db, bob.id, 'Q2', 5, 5)
  const players = [{ ...ann }, { id: bob.id, token: bobToken }, { ...cy }]
  return { id, ann, bob: players[1], cy, players, qs }
}

beforeAll(async () => { t = await makeTestDb() })
afterAll(async () => { await t.stop() })

describe('playerView before the lock', () => {
  it('shows only my answers, no numbers, no audit, no tokens', async () => {
    const s = await setup()
    const v = await playerView(t.db, s.ann.id)
    expect(v.me).toEqual({ id: s.ann.id, name: 'Ann' })
    expect(v.season).toMatchObject({ id: s.id, name: 'SB', locked: false, lockedAt: null, squaresPerPlayer: 5, kickoffAt: '2027-02-14T23:30:00.000Z' })
    expect(v.season.teamA).toEqual({ name: 'Seahawks', abbr: 'SEA', color: '#002a5c', color2: '#ffffff', logoUrl: null })
    expect(v.season.theme.a.bg).toMatch(/^#[0-9a-f]{6}$/)
    for (const q of ['Q1', 'Q2', 'Q3', 'FINAL'] as const) {
      expect(v.boards[q].rowNumbers).toBeNull()
      expect(v.boards[q].colNumbers).toBeNull()
    }
    expect(v.boards.Q1.squares).toEqual([
      { row: 0, col: 0, playerName: 'Ann', mine: true },
      { row: 0, col: 1, playerName: 'Bob', mine: false },
    ])
    expect(v.mine.Q1).toEqual([{ row: 0, col: 0 }])
    expect(v.remaining).toEqual({ Q1: 4, Q2: 5, Q3: 5, FINAL: 5 })
    expect(v.trivia.questions).toHaveLength(21)
    for (const [i, q] of v.trivia.questions.entries()) {
      expect(q).not.toHaveProperty('answers')
      expect(q.myAnswer).toBe(answerFor(s.qs[i], 0))
    }
    expect(v.trivia.leaderboard).toBeNull()
    expect(v).not.toHaveProperty('audit')
    const all = strings(v)
    for (const p of s.players) expect(all).not.toContain(p.token)
    expect(JSON.stringify(v)).not.toMatch(/token/i)
    expect(v.payouts).toEqual({ pot: 6000, buyIn: 2000, perQuarter: { Q1: 1000, Q2: 2000, Q3: 1000, FINAL: 4000 }, triviaPrize: 2000, payoutTotal: 10000, addsUp: false })
    expect(v.results.map((r) => r.quarter)).toEqual(['Q1', 'Q2', 'Q3', 'FINAL'])
    for (const r of v.results) {
      expect(r).not.toHaveProperty('unpaidWinner')
      expect(r).not.toHaveProperty('needsAdminDecision')
    }
    // JSON-safe: survives a round-trip unchanged (no Date objects)
    expect(JSON.parse(JSON.stringify(v))).toEqual(v)
  })

  it('throws NOT_FOUND for an unknown player', async () => {
    await expect(playerView(t.db, 999999)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('playerView after the lock', () => {
  it("shows everyone's answers, the numbers and the audit log, and no token anywhere", async () => {
    const s = await setup()
    await lockGame(t.db, s.id, 'admin')
    for (const p of s.players) {
      const v = await playerView(t.db, p.id)
      expect(v.season.locked).toBe(true)
      expect(v.season.lockedAt).toMatch(/^\d{4}-\d\d-\d\dT/)
      for (const q of ['Q1', 'Q2', 'Q3', 'FINAL'] as const) {
        expect([...v.boards[q].rowNumbers!].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
        expect(v.boards[q].colNumbers).toHaveLength(10)
      }
      for (const [i, q] of v.trivia.questions.entries()) {
        expect(q.answers).toEqual(expect.arrayContaining([
          { playerName: 'Ann', value: answerFor(s.qs[i], 0) },
          { playerName: 'Bob', value: answerFor(s.qs[i], 1 + i) },
        ]))
        expect(q.answers).toHaveLength(2)
      }
      const actions = v.audit!.map((e) => e.action)
      expect(actions).toEqual(expect.arrayContaining(['lock', 'player.add', 'player.reissue_token']))
      expect(v.audit!.find((e) => e.action === 'player.add')!.subject).toBe('Ann')
      for (const e of v.audit!) expect(Object.keys(e).sort()).toEqual(['action', 'actor', 'at', 'new', 'old', 'subject'])
      const all = strings(v)
      for (const other of s.players) expect(all).not.toContain(other.token)
      for (const other of s.players) expect(JSON.stringify(v)).not.toContain(other.token)
    }
  })

  it('reports no trivia winner until every question is resolved', async () => {
    const s = await setup()
    await lockGame(t.db, s.id, 'admin')
    let v = await playerView(t.db, s.ann.id)
    expect(v.trivia.triviaComplete).toBe(false)
    expect(v.trivia.leaderboard!.every((r) => r.winner === false)).toBe(true)
    // Resolve all but one: still no winner
    const qs = v.trivia.questions
    for (const q of qs.slice(0, -1)) await setCorrect(t.db, s.id, q.id, answerFor(s.qs[q.position - 1], 0))
    v = await playerView(t.db, s.ann.id)
    expect(v.trivia.triviaComplete).toBe(false)
    expect(v.trivia.leaderboard!.every((r) => r.winner === false)).toBe(true)
    expect(v.trivia.questions[0].correct).toBe(answerFor(s.qs[0], 0))
    expect(v.trivia.questions[20]).not.toHaveProperty('correct')
    await voidQuestion(t.db, s.id, qs[20].id) // void the tie-break: everything is now resolved
    v = await playerView(t.db, s.ann.id)
    expect(v.trivia.triviaComplete).toBe(true)
    expect(v.trivia.leaderboard!.find((r) => r.name === 'Ann')).toMatchObject({ winner: true, rank: 1, points: 20 })
    expect(v.trivia.leaderboard!.find((r) => r.name === 'Bob')!.winner).toBe(false)
    expect(v.trivia.prize).toBe(2000)
  })
})

describe('player audit log', () => {
  it('lists only result and membership actions, with no paid flags or decision notes', async () => {
    const s = await setup()
    await setPaid(t.db, s.id, s.ann.id, true)
    const extra = await addPlayer(t.db, s.id, 'Dee')
    await setPaid(t.db, s.id, extra.id, true)
    await removePlayer(t.db, s.id, extra.id)
    await lockGame(t.db, s.id, 'admin')
    await setManualScore(t.db, s.id, 'Q1', 3, 0)
    await recordDecision(t.db, s.id, 'Q1', 'secret admin note')
    const v = await playerView(t.db, s.ann.id)
    const actions = v.audit!.map((e) => e.action)
    expect(actions).toEqual(expect.arrayContaining(['player.add', 'player.remove', 'player.reissue_token', 'lock', 'score_manual']))
    expect(actions).not.toContain('player.paid')
    expect(actions).not.toContain('payout_decision')
    expect(actions).not.toContain('season.create')
    expect(strings(v.audit)).not.toContain('paid')
    expect(JSON.stringify(v.audit)).not.toContain('secret admin note')
    expect(v.audit!.find((e) => e.action === 'player.remove')!.old).toEqual({ name: 'Dee' })
    // the admin still sees the whole log
    const a = await adminView(t.db, s.id)
    expect(a.audit.map((e) => e.action)).toEqual(expect.arrayContaining(['player.paid', 'payout_decision', 'season.create']))
  })
})

describe('adminView', () => {
  it('adds tokens, links, paid, counts, empties, warnings and the audit log before the lock', async () => {
    const s = await setup()
    await setPaid(t.db, s.id, s.ann.id, true)
    const v = await adminView(t.db, s.id)
    expect(v.players).toEqual([
      { id: s.ann.id, name: 'Ann', token: s.ann.token, link: `/p/${s.ann.token}`, paid: true, squareCounts: { Q1: 1, Q2: 0, Q3: 0, FINAL: 0 } },
      { id: s.bob.id, name: 'Bob', token: s.bob.token, link: `/p/${s.bob.token}`, paid: false, squareCounts: { Q1: 1, Q2: 1, Q3: 0, FINAL: 0 } },
      { id: s.cy.id, name: 'Cy', token: s.cy.token, link: `/p/${s.cy.token}`, paid: false, squareCounts: { Q1: 0, Q2: 0, Q3: 0, FINAL: 0 } },
    ])
    expect(v.emptySquares).toEqual({ Q1: 98, Q2: 99, Q3: 100, FINAL: 100 })
    expect(v.warnings).toHaveLength(1)
    expect(v.audit.map((e) => e.action)).toContain('player.paid')
    expect(v.audit.find((e) => e.action === 'player.paid')).toMatchObject({ subject: 'Ann', old: false, new: true })
    expect(v.unresolvedQuestions).toHaveLength(21)
    expect(v.trivia.questions[0]).not.toHaveProperty('answers') // admin plays too: answers hidden until the lock
    expect(v.decisions).toEqual([])
    expect(v.season.locked).toBe(false)
  })

  it('flags an unpaid winner and shows the quarter decided once a decision is recorded', async () => {
    const s = await setup()
    await lockGame(t.db, s.id, 'admin')
    const b = (await pool().query(`select row_numbers, col_numbers from boards where season_id = $1 and quarter = 'Q1'`, [s.id])).rows[0]
    // Bob (unpaid) holds Q1 (0,1)
    await setManualScore(t.db, s.id, 'Q1', b.row_numbers[0], b.col_numbers[1])
    let v = await adminView(t.db, s.id)
    let q1 = v.results.find((r) => r.quarter === 'Q1')!
    expect(q1).toMatchObject({ complete: true, winnerName: 'Bob', unpaidWinner: true, needsAdminDecision: true, decided: false, amount: 1000 })
    const pv = await playerView(t.db, s.ann.id)
    expect(pv.results[0]).toEqual({ quarter: 'Q1', complete: true, winnerName: 'Bob', amount: 1000, rolledIn: 0 })
    expect(pv.scores.Q1).toEqual({ a: b.row_numbers[0], b: b.col_numbers[1] })
    await recordDecision(t.db, s.id, 'Q1', 'Bob pays later')
    v = await adminView(t.db, s.id)
    q1 = v.results.find((r) => r.quarter === 'Q1')!
    expect(q1).toMatchObject({ unpaidWinner: true, needsAdminDecision: false, decided: true })
    expect(v.decisions).toEqual([{ id: expect.any(Number), quarter: 'Q1', note: 'Bob pays later', at: expect.any(String) }])
  })

  it('a decision stops counting once the quarter score changes after it (final review M2)', async () => {
    const s = await setup()
    await lockGame(t.db, s.id, 'admin')
    const b = (await pool().query(`select row_numbers, col_numbers from boards where season_id = $1 and quarter = 'Q1'`, [s.id])).rows[0]
    await setManualScore(t.db, s.id, 'Q1', b.row_numbers[0], b.col_numbers[1]) // Bob (unpaid)
    await recordDecision(t.db, s.id, 'Q1', 'Bob pays later')
    expect((await adminView(t.db, s.id)).results[0]).toMatchObject({ decided: true, needsAdminDecision: false })
    // Corrected score, same unpaid winner: the earlier decision no longer counts.
    await setManualScore(t.db, s.id, 'Q1', b.row_numbers[0] + 10, b.col_numbers[1])
    expect((await adminView(t.db, s.id)).results[0]).toMatchObject({ winnerName: 'Bob', decided: false, needsAdminDecision: true })
    await recordDecision(t.db, s.id, 'Q1', 'Still pays later')
    expect((await adminView(t.db, s.id)).results[0]).toMatchObject({ decided: true, needsAdminDecision: false })
  })

  it('admin sees a later quarter waiting for an earlier one; players just see it pending (final review C1)', async () => {
    const s = await setup()
    await lockGame(t.db, s.id, 'admin')
    await setManualScore(t.db, s.id, 'Q2', 10, 7)
    const v = await adminView(t.db, s.id)
    expect(v.results[1]).toMatchObject({ quarter: 'Q2', complete: false, waitingFor: 'Q1', amount: 2000, rolledIn: 0 })
    const pv = await playerView(t.db, s.ann.id)
    expect(pv.results[1]).toEqual({ quarter: 'Q2', complete: false, winnerName: null, amount: 2000, rolledIn: 0 })
  })

  it('players never see trivia results before the lock; the admin does (final review M1)', async () => {
    const s = await setup()
    await setCorrect(t.db, s.id, Number(s.qs[0].id), answerFor(s.qs[0], 0))
    const pv = await playerView(t.db, s.ann.id)
    expect(pv.trivia.questions[0]).not.toHaveProperty('correct')
    expect((await adminView(t.db, s.id)).trivia.questions[0].correct).toBe(answerFor(s.qs[0], 0))
    await lockGame(t.db, s.id, 'admin')
    expect((await playerView(t.db, s.ann.id)).trivia.questions[0].correct).toBe(answerFor(s.qs[0], 0))
  })

  it('flags an unpaid trivia winner until a TRIVIA decision is recorded; players never see it', async () => {
    const s = await setup()
    await lockGame(t.db, s.id, 'admin')
    // Ann (unpaid) answered every question the "0" way: make those correct and void the tie-break.
    for (const q of s.qs.slice(0, 20)) await setCorrect(t.db, s.id, Number(q.id), answerFor(q, 0))
    await voidQuestion(t.db, s.id, Number(s.qs[20].id))
    let v = await adminView(t.db, s.id)
    expect(v.trivia).toMatchObject({ triviaComplete: true, unpaidWinner: true, needsAdminDecision: true, decided: false })
    await recordDecision(t.db, s.id, 'TRIVIA', 'Ann pays later')
    v = await adminView(t.db, s.id)
    expect(v.trivia).toMatchObject({ unpaidWinner: true, needsAdminDecision: false, decided: true })
    expect(v.decisions.map((d) => d.quarter)).toEqual(['TRIVIA'])
    const pv = await playerView(t.db, s.bob.id)
    expect(pv.trivia).not.toHaveProperty('needsAdminDecision')
    expect(pv.trivia).not.toHaveProperty('decided')
    expect(pv.trivia).not.toHaveProperty('unpaidWinner')
    expect(pv.audit!.map((e) => e.action)).not.toContain('payout_decision')
    expect(JSON.stringify(pv)).not.toContain('Ann pays later')
  })

  it('throws NOT_FOUND for an unknown season', async () => {
    await expect(adminView(t.db, 999999)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})
