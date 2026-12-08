import { describe, it, expect } from 'vitest'
import { drawNumbers, winningSquare, computePayouts } from '../../netlify/lib/rules/board'

const base = { Q1: 100, Q2: 200, Q3: 300, FINAL: 400 }

describe('drawNumbers', () => {
  it('returns 10 distinct digits 0-9', () => {
    const n = drawNumbers()
    expect([...n].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  })
  it('yields different orderings for different rngs', () => {
    const low = drawNumbers(() => 0)
    const high = drawNumbers(() => 0.999999)
    expect(low).not.toEqual(high)
    expect([...low].sort()).toEqual([...high].sort())
  })
})

describe('winningSquare', () => {
  const rows = [3, 1, 4, 5, 9, 2, 6, 7, 8, 0]
  const cols = [0, 9, 8, 7, 6, 5, 4, 3, 2, 1]
  it('uses last digits of each score', () => {
    expect(winningSquare(17, 3, rows, cols)).toEqual({ row: rows.indexOf(7), col: cols.indexOf(3) })
  })
  it('maps scores 0, 10, 20 to digit 0', () => {
    for (const s of [0, 10, 20]) {
      expect(winningSquare(s, s, rows, cols)).toEqual({ row: rows.indexOf(0), col: cols.indexOf(0) })
    }
  })
})

describe('computePayouts', () => {
  it('rolls an unclaimed Q1 into Q2', () => {
    const lines = computePayouts({ base, winners: { Q1: null, Q2: 4, Q3: 5, FINAL: 6 } })
    expect(lines[0]).toMatchObject({ quarter: 'Q1', playerId: null, amount: 0, needsAdminDecision: false })
    expect(lines[1]).toMatchObject({ quarter: 'Q2', playerId: 4, amount: 300, rolledIn: 100 })
  })
  it('cascades Q1 and Q2 into Q3', () => {
    const lines = computePayouts({ base, winners: { Q1: null, Q2: null, Q3: 5, FINAL: 6 } })
    expect(lines[2]).toMatchObject({ playerId: 5, amount: 600, rolledIn: 300 })
  })
  it('flags unclaimed FINAL for admin decision', () => {
    const lines = computePayouts({ base, winners: { Q1: 1, Q2: 2, Q3: null, FINAL: null } })
    expect(lines[3]).toMatchObject({ quarter: 'FINAL', playerId: null, amount: 700, rolledIn: 300, needsAdminDecision: true })
  })
  it('pays plainly when all claimed', () => {
    const lines = computePayouts({ base, winners: { Q1: 1, Q2: 2, Q3: 3, FINAL: 4 } })
    expect(lines.map(l => [l.playerId, l.amount, l.rolledIn])).toEqual([[1, 100, 0], [2, 200, 0], [3, 300, 0], [4, 400, 0]])
  })
})
