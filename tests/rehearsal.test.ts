import { describe, expect, it, vi } from 'vitest'
import { runRehearsal, type Claim } from '../scripts/rehearsal'

// lockGame draws the numbers with drawNumbers(); replace it with a fixed sequence so the winning
// squares are known in advance. lockGame draws row numbers then column numbers for Q1, Q2, Q3, FINAL.
const drawn = vi.hoisted(() => ({
  queue: [] as number[][],
  perms: [
    [4, 0, 7, 2, 9, 1, 8, 3, 6, 5], [6, 2, 0, 9, 4, 1, 7, 3, 8, 5], // Q1 rows, cols
    [1, 9, 3, 5, 7, 0, 2, 8, 4, 6], [8, 5, 7, 1, 0, 3, 9, 2, 6, 4], // Q2
    [2, 6, 9, 0, 3, 8, 5, 1, 7, 4], [9, 4, 1, 6, 0, 5, 3, 7, 2, 8], // Q3
    [7, 3, 0, 8, 1, 4, 9, 6, 2, 5], [5, 8, 2, 0, 7, 9, 4, 1, 6, 3], // FINAL
  ],
}))
vi.mock('../netlify/lib/rules/board', async (orig) => ({
  ...(await orig<typeof import('../netlify/lib/rules/board')>()),
  drawNumbers: () => {
    if (!drawn.queue.length) drawn.queue = drawn.perms.map((p) => [...p])
    return drawn.queue.shift()!
  },
}))

// Hand derivation (team A = KC = rows, team B = LAR = columns; a square wins on the LAST DIGIT of each score).
//
// tests/fixtures/espn-final.json, points per period (KC / LAR): Q1 0/0, Q2 9/7, Q3 0/3, Q4 8/0
//   cumulative after Q1  0-0   -> digits (0, 0)
//   cumulative after Q2  9-7   -> digits (9, 7)
//   cumulative after Q3  9-10  -> digits (9, 0)
//   final               17-10  -> digits (7, 0)
// tests/fixtures/espn-overtime.json has LAR 0/7/3/7/3 (KC 0/9/0/8/0): regulation LAR 17 + overtime 3 = 20, so FINAL is 17-20 (overtime counts
// toward the final), digits (7, 0). Q4 also differs from the final fixture (LAR 7 vs 0); cumulative Q1-Q3 are unchanged.
//
// The winning square is (row, col) = (position of KC's digit in the row numbers,
//                                      position of LAR's digit in the column numbers).
// With the fixed draw above:
//   Q1:    rows [4,0,7,2,9,1,8,3,6,5] -> 0 is at index 1; cols [6,2,0,9,4,1,7,3,8,5] -> 0 at index 2   => (1,2)
//   Q2:    rows [1,9,3,5,...]         -> 9 at 1;          cols [8,5,7,1,...]          -> 7 at 2          => (1,2)
//   Q3:    rows [2,6,9,0,...]         -> 9 at 2;          cols [9,4,1,6,0,...]        -> 0 at 4          => (2,4)
//   FINAL: rows [7,3,0,8,...]         -> 7 at 0;          cols [5,8,2,0,...]          -> 0 at 3          => (0,3)
//
// Claims: Ann holds Q1 (1,2); nobody holds Q2 (1,2) (Di holds the neighbour (1,3)); Bob holds Q3 (2,4);
// Cy holds FINAL (0,3) in the 'final' game, but in the overtime game holds (0,4) so FINAL is unclaimed.
// Payouts: Q1 $100, Q2 $200, Q3 $100, FINAL $400, trivia $200. Bob has not paid.
//   Q1    Ann  $100
//   Q2    nobody -> the $200 rolls into Q3
//   Q3    Bob  $100 + $200 rolled in = $300, and Bob is unpaid -> flagged
//   FINAL Cy   $400 (final game);  overtime game: unclaimed -> $400, admin decides
// Trivia: Ann and Cy answer all 20 correctly; the numeric tie-break answer is 50 and Ann (49) is closer
// than Cy (53), so Ann ranks first; Bob 18 correct, Di 10 correct.
const claims = (finalCell: [number, number]): Claim[] => [
  { player: 'Ann', quarter: 'Q1', row: 1, col: 2 },
  { player: 'Di', quarter: 'Q2', row: 1, col: 3 },
  { player: 'Bob', quarter: 'Q3', row: 2, col: 4 },
  { player: 'Cy', quarter: 'FINAL', row: finalCell[0], col: finalCell[1] },
  { player: 'Di', quarter: 'Q1', row: 9, col: 9 },
]

describe('rehearsal: final fixture', () => {
  it('replays the game and reports the hand-derived winners, payouts and flags', async () => {
    drawn.queue = []
    const r = await runRehearsal({ fixture: 'final', draws: null, claims: claims([0, 3]) })

    expect(r.numbers.Q1).toEqual({ rows: drawn.perms[0], cols: drawn.perms[1] })
    expect(r.numbers.FINAL).toEqual({ rows: drawn.perms[6], cols: drawn.perms[7] })

    expect(r.steps.map((s) => s.changedQuarters)).toEqual([[], [], ['Q1'], ['Q2'], ['Q3'], ['FINAL']])
    expect(r.scores.Q1).toMatchObject({ a: 0, b: 0, source: 'feed' })
    expect(r.scores.Q2).toMatchObject({ a: 9, b: 7 })
    expect(r.scores.Q3).toMatchObject({ a: 9, b: 10 })
    expect(r.scores.FINAL).toMatchObject({ a: 17, b: 10 })

    const by = Object.fromEntries(r.quarters.map((q) => [q.quarter, q]))
    expect(by.Q1).toMatchObject({ complete: true, winnerName: 'Ann', amount: 10000, rolledIn: 0, unpaidWinner: false })
    expect(by.Q2).toMatchObject({ complete: true, winnerName: null, amount: 0, rolledIn: 0 })
    expect(by.Q3).toMatchObject({ winnerName: 'Bob', amount: 30000, rolledIn: 20000, unpaidWinner: true })
    expect(by.FINAL).toMatchObject({ winnerName: 'Cy', amount: 40000, rolledIn: 0, unpaidWinner: false, needsAdminDecision: false })

    expect(r.trivia.map((p) => [p.name, p.points, p.rank, p.winner])).toEqual([
      ['Ann', 20, 1, true], ['Cy', 20, 2, false], ['Bob', 18, 3, false], ['Di', 10, 4, false],
    ])

    expect(r.flags.map((f) => [f.kind, f.quarter])).toEqual([['rolled_over', 'Q2'], ['unpaid_winner', 'Q3']])
    expect(r.flags[0].detail).toContain('$200.00')
    expect(r.flags[1].detail).toContain('Bob')
  }, 120_000)
})

describe('rehearsal: overtime fixture', () => {
  it('counts overtime in the final score and flags an unclaimed FINAL for an admin decision', async () => {
    drawn.queue = []
    const r = await runRehearsal({ fixture: 'overtime', draws: null, claims: claims([0, 4]) })

    expect(r.scores.Q3).toMatchObject({ a: 9, b: 10 })
    expect(r.scores.FINAL).toMatchObject({ a: 17, b: 20 }) // 10 regulation points + 3 overtime for LAR

    const by = Object.fromEntries(r.quarters.map((q) => [q.quarter, q]))
    expect(by.Q1.winnerName).toBe('Ann')
    expect(by.Q3).toMatchObject({ winnerName: 'Bob', amount: 30000 })
    expect(by.FINAL).toMatchObject({ winnerName: null, amount: 40000, needsAdminDecision: true })

    expect(r.flags.map((f) => [f.kind, f.quarter])).toEqual([
      ['rolled_over', 'Q2'], ['unpaid_winner', 'Q3'], ['final_unclaimed', 'FINAL'],
    ])
  }, 120_000)
})
