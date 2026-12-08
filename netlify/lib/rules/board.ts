import { randomInt } from 'node:crypto'
import { QUARTERS, type Quarter } from '../tx'

export type PayoutLine = {
  quarter: Quarter
  playerId: number | null
  amount: number
  rolledIn: number
  needsAdminDecision: boolean
}

/** Fisher-Yates shuffle of 0-9. rng returns a float in [0, 1). */
export function drawNumbers(rng?: () => number): number[] {
  const pick = rng ? (n: number) => Math.floor(rng() * n) : (n: number) => randomInt(n)
  const digits = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
  for (let i = digits.length - 1; i > 0; i--) {
    const j = pick(i + 1)
    ;[digits[i], digits[j]] = [digits[j], digits[i]]
  }
  return digits
}

export function winningSquare(
  scoreA: number,
  scoreB: number,
  rowNumbers: number[],
  colNumbers: number[],
): { row: number; col: number } {
  return {
    row: rowNumbers.indexOf(scoreA % 10),
    col: colNumbers.indexOf(scoreB % 10),
  }
}

export function computePayouts(input: {
  base: Record<Quarter, number>
  winners: Record<Quarter, number | null>
}): PayoutLine[] {
  const lines: PayoutLine[] = []
  let carry = 0
  for (const quarter of QUARTERS) {
    const playerId = input.winners[quarter]
    const rolledIn = carry
    const amount = input.base[quarter] + rolledIn
    if (playerId === null) {
      carry = amount
      lines.push({ quarter, playerId: null, amount: quarter === 'FINAL' ? amount : 0, rolledIn, needsAdminDecision: quarter === 'FINAL' })
    } else {
      carry = 0
      lines.push({ quarter, playerId, amount, rolledIn, needsAdminDecision: false })
    }
  }
  return lines
}
