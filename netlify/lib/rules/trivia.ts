import type { Quarter } from '../tx'

export type SuggestScores = Partial<Record<Quarter, { a: number; b: number }>>
export type AutoKey = 'WINNER' | 'HALFTIME_LEADER' | 'TOTAL_OU' | 'MARGIN_BAND'
export type BandOption = { key: string; min: number; max: number | null }

export function scoreAnswer(
  q: { kind: string; voided: boolean; correct: string | null },
  value: string | null,
): 0 | 1 {
  if (q.voided || value === null || q.correct === null) return 0
  return value === q.correct ? 1 : 0
}

export function rankPlayers(
  players: { id: number; points: number; tiebreak: number | null }[],
  actualTiebreak: number | null,
): { id: number; points: number; rank: number; winner: boolean }[] {
  if (!players.length) return []
  const top = Math.max(...players.map((p) => p.points))
  const dist = (p: { tiebreak: number | null }) =>
    p.tiebreak === null || actualTiebreak === null ? Infinity : Math.abs(p.tiebreak - actualTiebreak)
  const topGroup = players.filter((p) => p.points === top)
  const best = Math.min(...topGroup.map(dist))
  // Rank by points, then (within the max-points group only) tie-break distance.
  const key = (p: { points: number; tiebreak: number | null }) => [-p.points, p.points === top ? dist(p) : 0]
  const sorted = [...players].sort((x, y) => {
    const [a0, a1] = key(x)
    const [b0, b1] = key(y)
    return a0 - b0 || (a1 === b1 ? 0 : a1 < b1 ? -1 : 1) || x.id - y.id
  })
  return sorted.map((p) => {
    const k = key(p)
    const rank = sorted.filter((o) => {
      const ok = key(o)
      return ok[0] < k[0] || (ok[0] === k[0] && ok[1] < k[1])
    }).length + 1
    return { id: p.id, points: p.points, rank, winner: p.points === top && dist(p) === best }
  })
}

export function suggestAnswer(
  q: { auto_key: AutoKey; line?: number; options?: BandOption[] },
  scores: SuggestScores,
): string | null {
  const side = (s: { a: number; b: number } | undefined) => (!s || s.a === s.b ? null : s.a > s.b ? 'A' : 'B')
  switch (q.auto_key) {
    case 'WINNER': return side(scores.FINAL)
    case 'HALFTIME_LEADER': return side(scores.Q2)
    case 'TOTAL_OU': {
      const f = scores.FINAL
      if (!f || q.line === undefined) return null
      return f.a + f.b > q.line ? 'over' : 'under'
    }
    case 'MARGIN_BAND': {
      const f = scores.FINAL
      if (!f || !q.options) return null
      const m = Math.abs(f.a - f.b)
      return q.options.find((o) => m >= o.min && (o.max === null || m <= o.max))?.key ?? null
    }
  }
}
