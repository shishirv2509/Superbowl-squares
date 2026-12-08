import { describe, expect, it } from 'vitest'
import { rankPlayers, scoreAnswer, suggestAnswer } from '../../netlify/lib/rules/trivia'
import { STARTER_POOL } from '../../netlify/lib/question-pool'

describe('scoreAnswer', () => {
  it('scores 1 for a correct answer on a live question', () => {
    expect(scoreAnswer({ kind: 'mc', voided: false, correct: 'A' }, 'A')).toBe(1)
    expect(scoreAnswer({ kind: 'mc', voided: false, correct: 'A' }, 'B')).toBe(0)
  })
  it('scores 0 for a voided question, a null answer, or an unresolved question', () => {
    expect(scoreAnswer({ kind: 'mc', voided: true, correct: 'A' }, 'A')).toBe(0)
    expect(scoreAnswer({ kind: 'mc', voided: false, correct: 'A' }, null)).toBe(0)
    expect(scoreAnswer({ kind: 'mc', voided: false, correct: null }, 'A')).toBe(0)
  })
})

describe('rankPlayers', () => {
  it('ranks by points, best first', () => {
    const r = rankPlayers([{ id: 1, points: 11, tiebreak: 100 }, { id: 2, points: 12, tiebreak: 50 }], 100)
    expect(r.map((p) => [p.id, p.rank, p.winner])).toEqual([[2, 1, true], [1, 2, false]])
  })
  it('breaks a points tie by tie-break distance', () => {
    const r = rankPlayers([{ id: 1, points: 12, tiebreak: 100 }, { id: 2, points: 12, tiebreak: 104 }], 103)
    expect(r.map((p) => [p.id, p.rank, p.winner])).toEqual([[2, 1, true], [1, 2, false]])
  })
  it('a player with no tie-break loses a tie', () => {
    const r = rankPlayers([{ id: 1, points: 12, tiebreak: null }, { id: 2, points: 12, tiebreak: 999 }], 103)
    expect(r[0]).toMatchObject({ id: 2, winner: true })
    expect(r[1]).toMatchObject({ id: 1, winner: false, rank: 2 })
  })
  it('equal distance shares the win', () => {
    const r = rankPlayers([{ id: 1, points: 12, tiebreak: 100 }, { id: 2, points: 12, tiebreak: 106 }, { id: 3, points: 9, tiebreak: 103 }], 103)
    expect(r.filter((p) => p.winner).map((p) => p.id).sort()).toEqual([1, 2])
    expect(r.map((p) => p.rank)).toEqual([1, 1, 3])
  })
  it('with no actual tie-break yet, tied leaders all win', () => {
    const r = rankPlayers([{ id: 1, points: 5, tiebreak: 1 }, { id: 2, points: 5, tiebreak: 2 }], null)
    expect(r.every((p) => p.winner)).toBe(true)
  })
  it('handles an empty list', () => {
    expect(rankPlayers([], null)).toEqual([])
  })
})

describe('suggestAnswer', () => {
  const total = { auto_key: 'TOTAL_OU' as const, line: 47.5 }
  it('TOTAL_OU compares FINAL total to the line', () => {
    expect(suggestAnswer(total, { FINAL: { a: 27, b: 21 } })).toBe('over')
    expect(suggestAnswer(total, { FINAL: { a: 20, b: 21 } })).toBe('under')
    expect(suggestAnswer(total, {})).toBeNull()
  })
  it('WINNER uses FINAL, null when tied or missing', () => {
    expect(suggestAnswer({ auto_key: 'WINNER' }, { FINAL: { a: 10, b: 20 } })).toBe('B')
    expect(suggestAnswer({ auto_key: 'WINNER' }, { FINAL: { a: 21, b: 20 } })).toBe('A')
    expect(suggestAnswer({ auto_key: 'WINNER' }, { FINAL: { a: 20, b: 20 } })).toBeNull()
    expect(suggestAnswer({ auto_key: 'WINNER' }, {})).toBeNull()
  })
  it('HALFTIME_LEADER uses Q2 cumulative, null when tied', () => {
    expect(suggestAnswer({ auto_key: 'HALFTIME_LEADER' }, { Q2: { a: 3, b: 10 }, FINAL: { a: 30, b: 10 } })).toBe('B')
    expect(suggestAnswer({ auto_key: 'HALFTIME_LEADER' }, { Q2: { a: 7, b: 7 } })).toBeNull()
    expect(suggestAnswer({ auto_key: 'HALFTIME_LEADER' }, { Q1: { a: 7, b: 0 } })).toBeNull()
  })
  it('MARGIN_BAND picks the option containing |a-b|, supporting open-ended bands', () => {
    const options = [{ key: 'b1', min: 1, max: 7 }, { key: 'b2', min: 8, max: 14 }, { key: 'b3', min: 15, max: null }]
    const q = { auto_key: 'MARGIN_BAND' as const, options }
    expect(suggestAnswer(q, { FINAL: { a: 20, b: 13 } })).toBe('b1')
    expect(suggestAnswer(q, { FINAL: { a: 10, b: 24 } })).toBe('b2')
    expect(suggestAnswer(q, { FINAL: { a: 40, b: 10 } })).toBe('b3')
    expect(suggestAnswer(q, {})).toBeNull()
  })
})

describe('STARTER_POOL', () => {
  it('has about 40 questions and every over/under line ends in .5', () => {
    expect(STARTER_POOL.length).toBeGreaterThanOrEqual(40) // spec: a starter pool of about 40
    const ou = STARTER_POOL.filter((q) => q.kind === 'ou')
    expect(ou.length).toBeGreaterThan(3)
    for (const q of ou) expect((q.line as number) % 1).toBe(0.5)
  })
  it('has no duplicate prompts, and one question per auto-suggested kind (final review M7)', () => {
    const prompts = STARTER_POOL.map((q) => q.prompt.trim().toLowerCase())
    expect(new Set(prompts).size).toBe(prompts.length)
    expect(STARTER_POOL.filter((q) => q.autoKey === 'TOTAL_OU')).toHaveLength(1)
    expect(STARTER_POOL.filter((q) => q.autoKey === 'MARGIN_BAND')).toHaveLength(1)
  })
  it('has enough scored questions and num tie-break candidates', () => {
    expect(STARTER_POOL.filter((q) => q.kind !== 'num').length).toBeGreaterThanOrEqual(25)
    expect(STARTER_POOL.filter((q) => q.kind === 'num').length).toBeGreaterThanOrEqual(3)
  })
  it('mc questions have 2-5 keyed options and auto keys are well-formed', () => {
    for (const q of STARTER_POOL.filter((x) => x.kind === 'mc')) {
      const o = q.options as { key: string; label: string }[]
      expect(o.length).toBeGreaterThanOrEqual(2)
      expect(o.length).toBeLessThanOrEqual(5)
      expect(new Set(o.map((x) => x.key)).size).toBe(o.length)
    }
    for (const q of STARTER_POOL.filter((x) => x.autoKey === 'TOTAL_OU')) expect(q.kind).toBe('ou')
    for (const q of STARTER_POOL.filter((x) => x.autoKey === 'MARGIN_BAND')) expect(q.kind).toBe('mc')
  })
})
