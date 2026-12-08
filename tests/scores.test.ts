import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { makeTestDb } from './helpers/testdb'
import { GameError } from '../netlify/lib/errors'
import { addPlayer, createSeason } from '../netlify/lib/seasons'
import { claimSquare } from '../netlify/lib/squares'
import { recordDecision, quarterResults, recordFeedScores, setManualScore } from '../netlify/lib/scores'
import type { FeedSnapshot } from '../netlify/lib/scorefeed/types'
import type { Quarter } from '../netlify/lib/tx'
import { readFileSync } from 'node:fs'
import { parseScoreboard } from '../netlify/lib/scorefeed/espn'

const fixtureSnap = (n: string) =>
  parseScoreboard(JSON.parse(readFileSync(new URL(`./fixtures/${n}.json`, import.meta.url), 'utf8')), 'DAL', 'SEA')!

let t: Awaited<ReturnType<typeof makeTestDb>>
const pool = () => t.db.pool as unknown as Pool
const team = (k: string) => ({ key: k, name: k, abbr: k, color: '#000', color2: '#fff', logoKey: null })
const ID = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
const REV = [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]

async function season() {
  const { id } = await createSeason(t.db, {
    name: 'S', teamA: team('SEA'), teamB: team('DAL'), kickoffAt: new Date('2099-02-14T23:30:00Z'),
    squaresPerPlayer: 50, buyInCents: 2000,
    payoutCents: { Q1: 10000, Q2: 20000, Q3: 10000, FINAL: 40000, TRIVIA: 20000 },
  })
  return id
}
/** Pretend the game was locked, with known number layouts. */
async function draw(seasonId: number, rows = ID, cols = ID) {
  await pool().query(`update boards set row_numbers = $2, col_numbers = $3 where season_id = $1`, [seasonId, rows, cols])
}
const scoreRows = async (id: number) =>
  (await pool().query(`select quarter, team_a, team_b, source from scores where season_id = $1 order by quarter`, [id])).rows
const auditRows = async (id: number, action: string) =>
  (await pool().query(`select actor, subject, old, new from audit_log where season_id = $1 and action = $2`, [id, action])).rows
const snap = (status: FeedSnapshot['status'], period: number, ...periods: [number, number][]): FeedSnapshot =>
  ({ status, period, periods: periods.map(([a, b]) => ({ a, b })) })

beforeAll(async () => { t = await makeTestDb() })
afterAll(async () => { await t.stop() })

describe('recordFeedScores', () => {
  it('stores cumulative scores only for completed periods (period 3 in progress -> Q1, Q2)', async () => {
    const id = await season()
    const r = await recordFeedScores(t.db, id, snap('in', 3, [3, 0], [7, 7], [6, 1]))
    expect(r.changedQuarters).toEqual(['Q1', 'Q2'])
    expect(await scoreRows(id)).toEqual([
      { quarter: 'Q1', team_a: 3, team_b: 0, source: 'feed' },
      { quarter: 'Q2', team_a: 10, team_b: 7, source: 'feed' },
    ])
  })

  it('records Q1+Q2 at halftime, Q1 at the end of period 1, and nothing extra while a period runs (fixtures)', async () => {
    const half = await season()
    expect((await recordFeedScores(t.db, half, fixtureSnap('espn-halftime'))).changedQuarters).toEqual(['Q1', 'Q2'])
    const end1 = await season()
    expect((await recordFeedScores(t.db, end1, fixtureSnap('espn-end-period'))).changedQuarters).toEqual(['Q1'])
    const running = await season()
    expect((await recordFeedScores(t.db, running, fixtureSnap('espn-in-progress'))).changedQuarters).toEqual(['Q1'])
    const p3 = await season()
    expect((await recordFeedScores(t.db, p3, fixtureSnap('espn-period3'))).changedQuarters).toEqual(['Q1', 'Q2'])
  })

  it('stores no FINAL while the final linescores disagree with the headline score', async () => {
    const id = await season()
    const s = parseScoreboard(JSON.parse(readFileSync(new URL('./fixtures/espn-final-mismatch.json', import.meta.url), 'utf8')), 'KC', 'LAR')!
    const r = await recordFeedScores(t.db, id, s)
    expect(r.changedQuarters).toEqual(['Q1', 'Q2', 'Q3'])
    expect((await scoreRows(id)).map((x) => x.quarter)).not.toContain('FINAL')
  })

  it('stores nothing before kickoff or while period 1 is running', async () => {
    const id = await season()
    expect((await recordFeedScores(t.db, id, snap('pre', 0))).changedQuarters).toEqual([])
    expect((await recordFeedScores(t.db, id, snap('in', 1, [3, 0]))).changedQuarters).toEqual([])
    expect(await scoreRows(id)).toEqual([])
  })

  it('final stores Q1-Q3 and FINAL including overtime', async () => {
    const id = await season()
    const r = await recordFeedScores(t.db, id, snap('final', 5, [0, 0], [9, 7], [0, 3], [8, 7], [0, 3]))
    expect(r.changedQuarters).toEqual(['Q1', 'Q2', 'Q3', 'FINAL'])
    const rows = Object.fromEntries((await scoreRows(id)).map((x) => [x.quarter, [x.team_a, x.team_b]]))
    expect(rows).toEqual({ Q1: [0, 0], Q2: [9, 7], Q3: [9, 10], FINAL: [17, 20] })
  })

  it('the same snapshot twice changes nothing and writes no audit rows', async () => {
    const id = await season()
    const s = snap('in', 3, [3, 0], [7, 7], [6, 1])
    await recordFeedScores(t.db, id, s)
    const before = await pool().query(`select * from scores where season_id = $1 order by quarter`, [id])
    const again = await recordFeedScores(t.db, id, s)
    expect(again.changedQuarters).toEqual([])
    expect((await pool().query(`select * from scores where season_id = $1 order by quarter`, [id])).rows).toEqual(before.rows)
    expect(await auditRows(id, 'score_corrected')).toHaveLength(0)
  })

  it('a correction updates the score, moves the winning square and writes one score_corrected row', async () => {
    const id = await season()
    await draw(id)
    const ann = (await addPlayer(t.db, id, 'Ann')).id
    const bo = (await addPlayer(t.db, id, 'Bo')).id
    await claimSquare(t.db, ann, 'Q2', 0, 7) // 10-7
    await claimSquare(t.db, bo, 'Q2', 0, 0) // 10-10
    await recordFeedScores(t.db, id, snap('in', 3, [3, 0], [7, 7]))
    const q2 = async () => (await quarterResults(t.db, id)).find((r) => r.quarter === 'Q2')!
    expect((await q2()).winnerName).toBe('Ann')

    const r = await recordFeedScores(t.db, id, snap('in', 3, [3, 0], [7, 10]))
    expect(r.changedQuarters).toEqual(['Q2'])
    expect((await q2()).winnerName).toBe('Bo')
    const audits = await auditRows(id, 'score_corrected')
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ actor: 'system', subject: 'Q2', old: { a: 10, b: 7 }, new: { a: 10, b: 10 } })
  })

  it('never overwrites a manual score', async () => {
    const id = await season()
    await setManualScore(t.db, id, 'Q2', 14, 3)
    const r = await recordFeedScores(t.db, id, snap('in', 3, [3, 0], [7, 7]))
    expect(r.changedQuarters).toEqual(['Q1'])
    expect((await scoreRows(id)).find((x) => x.quarter === 'Q2')).toEqual({ quarter: 'Q2', team_a: 14, team_b: 3, source: 'manual' })
    expect(await auditRows(id, 'score_corrected')).toHaveLength(0)
  })

  it('rejects an unknown season', async () => {
    const err = await recordFeedScores(t.db, 999999, snap('final', 4, [1, 0], [0, 0], [0, 0], [0, 0])).then(() => null, (e) => e)
    expect(err).toBeInstanceOf(GameError)
    expect(err.code).toBe('NOT_FOUND')
  })
})

describe('setManualScore', () => {
  it('stores a manual score, audits old/new as admin, and replaces an earlier feed value', async () => {
    const id = await season()
    await recordFeedScores(t.db, id, snap('in', 3, [3, 0], [7, 7]))
    await setManualScore(t.db, id, 'Q2', 10, 10)
    expect((await scoreRows(id)).find((x) => x.quarter === 'Q2')).toEqual({ quarter: 'Q2', team_a: 10, team_b: 10, source: 'manual' })
    const audits = await auditRows(id, 'score_manual')
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ actor: 'admin', subject: 'Q2', old: { a: 10, b: 7 }, new: { a: 10, b: 10 } })
  })

  it('rejects negative or non-integer scores and unknown quarters', async () => {
    const id = await season()
    for (const [q, a, b] of [['Q1', -1, 0], ['Q1', 1.5, 0], ['Q9', 1, 1]] as [string, number, number][]) {
      const err = await setManualScore(t.db, id, q as Quarter, a, b).then(() => null, (e) => e)
      expect(err).toBeInstanceOf(GameError)
      expect(err.code).toBe('INVALID')
    }
  })
})

describe('quarterResults', () => {
  it('lists four quarters with planned amounts and no winners before any score', async () => {
    const id = await season()
    await draw(id)
    const rs = await quarterResults(t.db, id)
    expect(rs.map((r) => [r.quarter, r.complete, r.winnerPlayerId, r.amount, r.rolledIn])).toEqual([
      ['Q1', false, null, 10000, 0], ['Q2', false, null, 20000, 0], ['Q3', false, null, 10000, 0], ['FINAL', false, null, 40000, 0],
    ])
    expect(rs.every((r) => !r.needsAdminDecision && !r.unpaidWinner && r.winnerName === null)).toBe(true)
  })

  it('does not compute a winner from a score while board numbers are undrawn', async () => {
    const id = await season()
    await setManualScore(t.db, id, 'Q1', 3, 0)
    const q1 = (await quarterResults(t.db, id))[0]
    expect(q1).toMatchObject({ complete: false, winnerPlayerId: null, amount: 10000 })
  })

  it('0-0 picks the square under digit 0 on both axes', async () => {
    const id = await season()
    await draw(id, REV, REV) // digit 0 is at index 9
    const p = (await addPlayer(t.db, id, 'Ann')).id
    await claimSquare(t.db, p, 'Q1', 9, 9)
    await recordFeedScores(t.db, id, snap('in', 2, [0, 0]))
    const q1 = (await quarterResults(t.db, id))[0]
    expect(q1).toMatchObject({ complete: true, winnerPlayerId: p, winnerName: 'Ann', amount: 10000, rolledIn: 0 })
  })

  it('flags an unpaid winner without changing the amount', async () => {
    const id = await season()
    await draw(id)
    const p = (await addPlayer(t.db, id, 'Ann')).id
    await claimSquare(t.db, p, 'Q1', 3, 0)
    await recordFeedScores(t.db, id, snap('in', 2, [3, 0]))
    let q1 = (await quarterResults(t.db, id))[0]
    expect(q1).toMatchObject({ winnerPlayerId: p, unpaidWinner: true, amount: 10000, needsAdminDecision: false })
    await pool().query(`update players set paid = true where id = $1`, [p])
    q1 = (await quarterResults(t.db, id))[0]
    expect(q1).toMatchObject({ unpaidWinner: false, amount: 10000 })
  })

  it('an unclaimed winning square rolls the money into the next quarter', async () => {
    const id = await season()
    await draw(id)
    const p = (await addPlayer(t.db, id, 'Ann')).id
    await claimSquare(t.db, p, 'Q2', 0, 7) // Q2 = 10-7
    await recordFeedScores(t.db, id, snap('in', 3, [3, 0], [7, 7]))
    const [q1, q2, q3] = await quarterResults(t.db, id)
    expect(q1).toMatchObject({ complete: true, winnerPlayerId: null, amount: 0, rolledIn: 0, needsAdminDecision: false })
    expect(q2).toMatchObject({ complete: true, winnerPlayerId: p, amount: 30000, rolledIn: 10000 })
    expect(q3).toMatchObject({ complete: false, winnerPlayerId: null, amount: 10000, rolledIn: 0 })
  })

  it('a later quarter scored before an earlier one waits instead of counting money twice (final review C1)', async () => {
    const id = await season() // Q1 $100, Q2 $200, Q3 $100, FINAL $400
    await draw(id)
    const p = (await addPlayer(t.db, id, 'Ann')).id
    await claimSquare(t.db, p, 'Q2', 0, 7) // Q2 = 10-7
    await setManualScore(t.db, id, 'Q2', 10, 7) // Q2 entered before Q1
    let rs = await quarterResults(t.db, id)
    expect(rs[0]).toMatchObject({ quarter: 'Q1', complete: false, waitingFor: null, amount: 10000, rolledIn: 0 })
    expect(rs[1]).toMatchObject({ quarter: 'Q2', complete: false, waitingFor: 'Q1', winnerPlayerId: null, amount: 20000, rolledIn: 0, needsAdminDecision: false })
    expect(rs[2]).toMatchObject({ quarter: 'Q3', complete: false, waitingFor: null, amount: 10000, rolledIn: 0 })
    // Nothing is counted twice: the amounts still add up to the planned payouts.
    expect(rs.reduce((t, r) => t + r.amount, 0)).toBe(80000)
    // Q1 arrives (unclaimed): everything recomputes and Q1's money rolls into Q2 once.
    await setManualScore(t.db, id, 'Q1', 3, 0)
    rs = await quarterResults(t.db, id)
    expect(rs[0]).toMatchObject({ complete: true, waitingFor: null, winnerPlayerId: null, amount: 0 })
    expect(rs[1]).toMatchObject({ complete: true, waitingFor: null, winnerPlayerId: p, amount: 30000, rolledIn: 10000 })
    expect(rs[2]).toMatchObject({ complete: false, amount: 10000, rolledIn: 0 })
  })

  it('every quarter after an open one waits, and the open one keeps the rollover it already earned', async () => {
    const id = await season()
    await draw(id)
    await setManualScore(t.db, id, 'Q1', 3, 0) // unclaimed: rolls into Q2
    await setManualScore(t.db, id, 'Q3', 17, 14)
    await setManualScore(t.db, id, 'FINAL', 24, 21)
    const rs = await quarterResults(t.db, id)
    expect(rs.map((r) => [r.quarter, r.complete, r.waitingFor, r.amount, r.rolledIn])).toEqual([
      ['Q1', true, null, 0, 0], ['Q2', false, null, 30000, 10000], ['Q3', false, 'Q2', 10000, 0], ['FINAL', false, 'Q2', 40000, 0],
    ])
    expect(rs.some((r) => r.needsAdminDecision)).toBe(false)
  })

  it('an unclaimed FINAL keeps the accumulated amount and needs an admin decision', async () => {
    const id = await season()
    await draw(id)
    await recordFeedScores(t.db, id, snap('final', 4, [0, 0], [0, 0], [0, 0], [0, 0]))
    const rs = await quarterResults(t.db, id)
    expect(rs.slice(0, 3).map((r) => r.amount)).toEqual([0, 0, 0])
    expect(rs[3]).toMatchObject({ complete: true, winnerPlayerId: null, amount: 80000, rolledIn: 40000, needsAdminDecision: true })
  })
})

describe('recordDecision', () => {
  it('stores the note and audits it as admin', async () => {
    const id = await season()
    await recordDecision(t.db, id, 'FINAL', 'Split among all players')
    const rows = (await pool().query(`select quarter, note from payout_decisions where season_id = $1`, [id])).rows
    expect(rows).toEqual([{ quarter: 'FINAL', note: 'Split among all players' }])
    expect(await auditRows(id, 'payout_decision')).toMatchObject([{ actor: 'admin', subject: 'FINAL', new: { note: 'Split among all players' } }])
  })

  it('accepts the trivia prize as a decision subject (spec §13 unpaid trivia winner)', async () => {
    const id = await season()
    await recordDecision(t.db, id, 'TRIVIA', 'Ann pays at the party')
    const rows = (await pool().query(`select quarter, note from payout_decisions where season_id = $1`, [id])).rows
    expect(rows).toEqual([{ quarter: 'TRIVIA', note: 'Ann pays at the party' }])
    expect(await auditRows(id, 'payout_decision')).toMatchObject([{ actor: 'admin', subject: 'TRIVIA', new: { note: 'Ann pays at the party' } }])
  })

  it('rejects anything that is not a quarter or TRIVIA', async () => {
    const id = await season()
    const err = await recordDecision(t.db, id, 'Q5' as never, 'x').then(() => null, (e) => e)
    expect(err).toBeInstanceOf(GameError)
    expect(err.code).toBe('INVALID')
  })

  it('rejects an unknown season', async () => {
    const err = await recordDecision(t.db, 999999, 'FINAL', 'x').then(() => null, (e) => e)
    expect(err).toBeInstanceOf(GameError)
    expect(err.code).toBe('NOT_FOUND')
  })
})
