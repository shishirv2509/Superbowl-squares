export type FeedSnapshot = {
  status: 'pre' | 'in' | 'final'
  /** Current period (1-4, 5+ for overtime); 0 before kickoff. */
  period: number
  /** Points scored in each single period so far. a = team A (rows), b = team B (columns). */
  periods: { a: number; b: number }[]
}

export interface ScoreFeed {
  getSnapshot(teamAKey: string, teamBKey: string): Promise<FeedSnapshot | null>
}
