import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { makeTestDb } from './helpers/testdb'
import { addPlayer, createSeason } from '../netlify/lib/seasons'
import { lockGame } from '../netlify/lib/lock'
import {
  drawQuestions, leaderboard, saveAnswer, seedPool, setCorrect, swapQuestion, voidQuestion,
} from '../netlify/lib/trivia'

let t: Awaited<ReturnType<typeof makeTestDb>>
const pool = () => t.db.pool as unknown as Pool
const team = (k: string, name: string) => ({ key: k, name, abbr: k, color: '#000', color2: '#fff', logoKey: null })

async function season(year = 2027) {
  const { id } = await createSeason(t.db, {
    name: 'S', teamA: team('a', 'Hawks'), teamB: team('b', 'Pats'), kickoffAt: new Date(`${year}-02-14T23:30:00Z`),
    squaresPerPlayer: 5, buyInCents: 2000, payoutCents: { Q1: 1, Q2: 1, Q3: 1, FINAL: 1, TRIVIA: 1 },
  })
  await seedPool(t.db, year)
  return id
}
const qs = async (id: number) =>
  (await pool().query(`select * from season_questions where season_id = $1 order by position`, [id])).rows
const auditCount = async (id: number, action: string) =>
  Number((await pool().query(`select count(*) n from audit_log where season_id = $1 and action = $2`, [id, action])).rows[0].n)

beforeAll(async () => { t = await makeTestDb() })
afterAll(async () => { await t.stop() })

describe('seedPool', () => {
  it('is idempotent per year', async () => {
    await seedPool(t.db, 2031)
    const n = async () => Number((await pool().query(`select count(*) n from question_pool where year = 2031`)).rows[0].n)
    const first = await n()
    expect(first).toBeGreaterThan(30)
    await seedPool(t.db, 2031)
    expect(await n()).toBe(first)
  })
})

describe('drawQuestions', () => {
  it('produces 21 rows with exactly one tie-break, substituting team names', async () => {
    const id = await season()
    await drawQuestions(t.db, id)
    const rows = await qs(id)
    expect(rows).toHaveLength(21)
    expect(rows.map((r) => r.position)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1))
    expect(rows.filter((r) => r.is_tiebreak)).toHaveLength(1)
    expect(rows[20]).toMatchObject({ is_tiebreak: true, kind: 'num' })
    expect(rows.slice(0, 20).every((r) => r.kind !== 'num' && !r.is_tiebreak)).toBe(true)
    expect(JSON.stringify(rows)).not.toMatch(/\{[AB]\}/)
    expect(await auditCount(id, 'trivia.draw')).toBe(1)
  })
  it('redraw before lock replaces rows and answers; refused after lock', async () => {
    const id = await season()
    const { id: p } = await addPlayer(t.db, id, 'Ann')
    await drawQuestions(t.db, id)
    const first = await qs(id)
    await saveAnswer(t.db, p, Number(first[0].id), first[0].kind === 'ou' ? 'over' : (first[0].options as { key: string }[])[0].key)
    await drawQuestions(t.db, id)
    expect(await qs(id)).toHaveLength(21)
    expect(Number((await pool().query(`select count(*) n from answers where player_id = $1`, [p])).rows[0].n)).toBe(0)
    await lockGame(t.db, id, 'admin')
    await expect(drawQuestions(t.db, id)).rejects.toMatchObject({ code: 'LOCKED' })
  })
  it('throws INVALID when the pool is too small', async () => {
    const id = await season(1999) // season() seeds the pool; empty it again
    await pool().query(`delete from question_pool where year = 1999`)
    await expect(drawQuestions(t.db, id)).rejects.toMatchObject({ code: 'INVALID' })
  })
})

describe('swapQuestion', () => {
  it('replaces a position from the pool or a custom question, and is refused after lock', async () => {
    const id = await season()
    await drawQuestions(t.db, id)
    await swapQuestion(t.db, id, 3, { custom: { kind: 'ou', prompt: 'Custom?', options: null, line: 2.5 } })
    const r = (await qs(id))[2]
    expect(r).toMatchObject({ kind: 'ou', prompt: 'Custom?', position: 3 })
    expect(Number(r.line)).toBe(2.5)
    const pq = (await pool().query(`select id from question_pool where year = 2027 and kind = 'mc' limit 1`)).rows[0].id
    await swapQuestion(t.db, id, 3, { poolQuestionId: Number(pq) })
    expect((await qs(id))[2].kind).toBe('mc')
    await expect(swapQuestion(t.db, id, 99, { poolQuestionId: Number(pq) })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await lockGame(t.db, id, 'admin')
    await expect(swapQuestion(t.db, id, 3, { poolQuestionId: Number(pq) })).rejects.toMatchObject({ code: 'LOCKED' })
  })
})

describe('swapQuestion custom validation', () => {
  const opts = (...keys: string[]) => keys.map((key) => ({ key, label: `L${key}` }))
  const band = [{ key: 'b1', label: 'Low', min: 1, max: 7 }, { key: 'b2', label: 'High', min: 8, max: null }]
  const bad: [string, unknown][] = [
    ['unknown kind', { kind: 'text', prompt: 'P', options: null }],
    ['mc option missing key', { kind: 'mc', prompt: 'P', options: [{ label: 'x' }, { key: 'b', label: 'y' }] }],
    ['mc duplicate keys', { kind: 'mc', prompt: 'P', options: opts('a', 'a') }],
    ['mc empty label', { kind: 'mc', prompt: 'P', options: [{ key: 'a', label: ' ' }, { key: 'b', label: 'y' }] }],
    ['mc options not an array', { kind: 'mc', prompt: 'P', options: null }],
    ['ou with options', { kind: 'ou', prompt: 'P', options: opts('a', 'b'), line: 1.5 }],
    ['num with options', { kind: 'num', prompt: 'P', options: opts('a', 'b') }],
    ['TOTAL_OU on an mc', { kind: 'mc', prompt: 'P', options: opts('a', 'b'), autoKey: 'TOTAL_OU' }],
    ['MARGIN_BAND options missing min/max', { kind: 'mc', prompt: 'P', options: opts('a', 'b'), autoKey: 'MARGIN_BAND' }],
    ['WINNER options not A and B', { kind: 'mc', prompt: 'P', options: opts('x', 'y'), autoKey: 'WINNER' }],
    ['HALFTIME_LEADER with extra option', { kind: 'mc', prompt: 'P', options: opts('A', 'B', 'C'), autoKey: 'HALFTIME_LEADER' }],
    ['unknown autoKey', { kind: 'mc', prompt: 'P', options: opts('a', 'b'), autoKey: 'NOPE' }],
  ]
  it.each(bad)('rejects %s', async (_name, custom) => {
    const id = await season()
    await drawQuestions(t.db, id)
    await expect(swapQuestion(t.db, id, 2, { custom: custom as never })).rejects.toMatchObject({ code: 'INVALID' })
  })
  it('accepts a valid custom question of each kind', async () => {
    const id = await season()
    await drawQuestions(t.db, id)
    await swapQuestion(t.db, id, 1, { custom: { kind: 'mc', prompt: 'Who wins {A}?', options: opts('A', 'B'), autoKey: 'WINNER' } })
    await swapQuestion(t.db, id, 2, { custom: { kind: 'mc', prompt: 'Margin', options: band, autoKey: 'MARGIN_BAND' } })
    await swapQuestion(t.db, id, 3, { custom: { kind: 'ou', prompt: 'Total', options: null, line: 40.5, autoKey: 'TOTAL_OU' } })
    await swapQuestion(t.db, id, 21, { custom: { kind: 'num', prompt: 'Points', options: null } })
    const rows = await qs(id)
    expect(rows[0].prompt).toBe('Who wins Hawks?')
    expect(rows.map((r) => r.kind).slice(0, 3)).toEqual(['mc', 'mc', 'ou'])
    expect(rows[20].is_tiebreak).toBe(true)
  })
})

describe('saveAnswer', () => {
  it('validates values against the question kind', async () => {
    const id = await season()
    const { id: p } = await addPlayer(t.db, id, 'Bo')
    await drawQuestions(t.db, id)
    await swapQuestion(t.db, id, 1, { custom: { kind: 'ou', prompt: 'OU', options: null, line: 10.5 } })
    const rows = await qs(id)
    const ou = Number(rows[0].id)
    await expect(saveAnswer(t.db, p, ou, 'maybe')).rejects.toMatchObject({ code: 'INVALID' })
    await saveAnswer(t.db, p, ou, 'over')
    await saveAnswer(t.db, p, ou, 'under')
    const stored = (await pool().query(`select value from answers where player_id = $1 and season_question_id = $2`, [p, ou])).rows
    expect(stored).toEqual([{ value: 'under' }])
    const tb = Number(rows[20].id)
    await expect(saveAnswer(t.db, p, tb, '-3')).rejects.toMatchObject({ code: 'INVALID' })
    await expect(saveAnswer(t.db, p, tb, '45.5')).rejects.toMatchObject({ code: 'INVALID' })
    await saveAnswer(t.db, p, tb, '45')
    const mc = rows.find((r) => r.kind === 'mc')
    if (mc) await expect(saveAnswer(t.db, p, Number(mc.id), 'zzz')).rejects.toMatchObject({ code: 'INVALID' })
  })
  it('rejects a question from another season and is refused after lock', async () => {
    const a = await season()
    const b = await season()
    const { id: p } = await addPlayer(t.db, a, 'Cy')
    await drawQuestions(t.db, a)
    await drawQuestions(t.db, b)
    const other = Number((await qs(b))[0].id)
    await expect(saveAnswer(t.db, p, other, 'over')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await swapQuestion(t.db, a, 1, { custom: { kind: 'ou', prompt: 'OU', options: null, line: 1.5 } })
    const mine = Number((await qs(a))[0].id)
    await lockGame(t.db, a, 'admin')
    await expect(saveAnswer(t.db, p, mine, 'over')).rejects.toMatchObject({ code: 'LOCKED' })
  })
})

describe('results and leaderboard', () => {
  it('scores blank and partial sheets without throwing, honours void and tie-break', async () => {
    const id = await season()
    const { id: p1 } = await addPlayer(t.db, id, 'One')
    const { id: p2 } = await addPlayer(t.db, id, 'Two')
    await addPlayer(t.db, id, 'Blank')
    await drawQuestions(t.db, id)
    for (const pos of [1, 2, 3]) await swapQuestion(t.db, id, pos, { custom: { kind: 'ou', prompt: `Q${pos}`, options: null, line: 5.5 } })
    await swapQuestion(t.db, id, 21, { custom: { kind: 'num', prompt: 'Total?', options: null } })
    const rows = await qs(id)
    const q = (pos: number) => Number(rows[pos - 1].id)
    await saveAnswer(t.db, p1, q(1), 'over'); await saveAnswer(t.db, p1, q(2), 'over'); await saveAnswer(t.db, p1, q(21), '100')
    await saveAnswer(t.db, p2, q(1), 'over'); await saveAnswer(t.db, p2, q(2), 'under'); await saveAnswer(t.db, p2, q(21), '103')
    // nothing resolved yet: everyone 0, no throw
    let lb = await leaderboard(t.db, id)
    expect(lb).toHaveLength(3)
    expect(lb.every((r) => r.points === 0)).toBe(true)
    await setCorrect(t.db, id, q(1), 'over')
    await setCorrect(t.db, id, q(2), 'over')
    await setCorrect(t.db, id, q(3), 'over')
    await voidQuestion(t.db, id, q(2))
    await setCorrect(t.db, id, q(21), '102')
    lb = await leaderboard(t.db, id)
    const by = Object.fromEntries(lb.map((r) => [r.name, r]))
    expect(by.One.points).toBe(1)
    expect(by.Two.points).toBe(1)
    expect(by.Blank.points).toBe(0)
    expect(by.Two.winner).toBe(true) // 103 is closer to 102 than 100
    expect(by.One.winner).toBe(false)
    expect(by.Two.rank).toBe(1)
    expect(await auditCount(id, 'trivia.correct')).toBe(4)
    expect(await auditCount(id, 'trivia.void')).toBe(1)
    await expect(setCorrect(t.db, id, q(1), 'maybe')).rejects.toMatchObject({ code: 'INVALID' })
  })
  it('setCorrect and voidQuestion stay allowed after lock', async () => {
    const id = await season()
    await drawQuestions(t.db, id)
    await swapQuestion(t.db, id, 1, { custom: { kind: 'ou', prompt: 'OU', options: null, line: 1.5 } })
    const q = Number((await qs(id))[0].id)
    await lockGame(t.db, id, 'admin')
    await setCorrect(t.db, id, q, 'under')
    await voidQuestion(t.db, id, q)
    expect((await qs(id))[0]).toMatchObject({ correct: 'under', voided: true })
  })
})
