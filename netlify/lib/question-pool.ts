import type { Db } from './tx'

export type PoolQuestion = {
  kind: 'mc' | 'ou' | 'num'
  prompt: string
  options: unknown[] | null
  line?: number
  autoKey?: 'WINNER' | 'HALFTIME_LEADER' | 'TOTAL_OU' | 'MARGIN_BAND'
}

// {A} / {B} are replaced with the season's team names when a question is drawn.
// Team A is "down the side", Team B "across the top"; team answer keys are 'A' and 'B'.
const teams = [{ key: 'A', label: '{A}' }, { key: 'B', label: '{B}' }]
const yesNo = [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }]
const mc = (prompt: string, labels: string[], autoKey?: PoolQuestion['autoKey']): PoolQuestion => ({
  kind: 'mc', prompt, options: labels.map((label, i) => ({ key: `o${i + 1}`, label })), autoKey,
})
const teamQ = (prompt: string, autoKey?: PoolQuestion['autoKey']): PoolQuestion => ({ kind: 'mc', prompt, options: teams, autoKey })
const yn = (prompt: string): PoolQuestion => ({ kind: 'mc', prompt, options: yesNo })
const ou = (prompt: string, line: number, autoKey?: PoolQuestion['autoKey']): PoolQuestion => ({ kind: 'ou', prompt, options: null, line, autoKey })
const num = (prompt: string): PoolQuestion => ({ kind: 'num', prompt, options: null })

export const STARTER_POOL: PoolQuestion[] = [
  // Auto-suggestable from the scoreboard
  teamQ('Who wins the game?', 'WINNER'),
  teamQ('Who leads at halftime?', 'HALFTIME_LEADER'),
  ou('Total combined points (final score)', 47.5, 'TOTAL_OU'),
  ou('Total combined points (final score)', 51.5, 'TOTAL_OU'),
  {
    kind: 'mc', prompt: 'Winning margin', autoKey: 'MARGIN_BAND',
    options: [
      { key: 'm1', label: '1-6 points', min: 1, max: 6 },
      { key: 'm2', label: '7-13 points', min: 7, max: 13 },
      { key: 'm3', label: '14-20 points', min: 14, max: 20 },
      { key: 'm4', label: '21+ points', min: 21, max: null },
    ],
  },
  {
    kind: 'mc', prompt: 'Final margin of victory', autoKey: 'MARGIN_BAND',
    options: [
      { key: 'm1', label: 'One score (1-8)', min: 1, max: 8 },
      { key: 'm2', label: '9-16 points', min: 9, max: 16 },
      { key: 'm3', label: '17+ points', min: 17, max: null },
    ],
  },
  // Game flow (manual)
  mc('Coin toss result', ['Heads', 'Tails']),
  teamQ('Which team wins the coin toss?'),
  teamQ('Which team scores first?'),
  teamQ('Which team scores last?'),
  mc('How does the first score of the game happen?', ['Touchdown', 'Field goal', 'Safety', 'Other']),
  mc('Which kind of score comes first?', ['Rushing touchdown', 'Passing touchdown', 'Field goal', 'Defense or special teams']),
  yn('Does the game go to overtime?'),
  yn('Is there a defensive or special-teams touchdown?'),
  yn('Is there a successful two-point conversion?'),
  yn('Is there a missed extra point?'),
  yn('Is there a safety?'),
  yn('Does either team score in the final two minutes of the first half?'),
  yn('Is there a score in the first quarter by both teams?'),
  ou('Total field goals made by both teams', 3.5),
  ou('Total touchdowns scored by both teams', 5.5),
  ou('Total turnovers (interceptions + lost fumbles) by both teams', 2.5),
  ou('Total sacks by both teams', 5.5),
  ou('Longest field goal made (yards)', 49.5),
  ou('Longest touchdown of the game (yards)', 39.5),
  ou('Total penalties accepted against both teams', 11.5),
  ou('Total passing yards by the winning quarterback', 249.5),
  ou('{A} total points', 23.5),
  ou('{B} total points', 23.5),
  // Players and awards
  mc('Super Bowl MVP position', ['Quarterback', 'Running back', 'Wide receiver / tight end', 'Defense or special teams']),
  teamQ('Which team does the Super Bowl MVP play for?'),
  yn('Does a quarterback throw for 300 or more yards?'),
  yn('Does any player rush for 100 or more yards?'),
  yn('Does any player have 100 or more receiving yards?'),
  mc('Color of the Gatorade shower', ['Orange', 'Blue', 'Yellow / green', 'Red / purple', 'Clear / none']),
  // Entertainment
  ou('Length of the national anthem (seconds)', 119.5),
  mc('Halftime show: how many songs are performed?', ['Fewer than 8', '8-10', '11 or more']),
  yn('Does the halftime show feature a surprise guest performer?'),
  mc('Halftime show genre', ['Pop', 'Hip-hop / R&B', 'Rock', 'Latin / country / other']),
  yn('Is there a political or social-issue mention in the halftime show?'),
  mc('First commercial after kickoff is for', ['Beer or drinks', 'Car or truck', 'Tech or AI', 'Food or snack', 'Something else']),
  // Tie-break candidates (nearest answer wins)
  num('Total combined points in the game'),
  num('Total yards of the longest scoring play'),
  num('Total combined passing yards by both quarterbacks'),
  num('Combined points scored in the second half'),
]

export async function seedPool(db: Db, year: number): Promise<void> {
  const pool = db.pool as unknown as { query: (sql: string, params: unknown[]) => Promise<{ rows: { n: number | string }[] }> }
  const { rows } = await pool.query(`select count(*)::int as n from question_pool where year = $1`, [year])
  if (Number(rows[0].n) > 0) return
  const values: unknown[] = []
  const tuples = STARTER_POOL.map((q, i) => {
    values.push(year, q.kind, q.prompt, q.options === null ? null : JSON.stringify(q.options), q.line ?? null, q.autoKey ?? null)
    const b = i * 6
    return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}::jsonb, $${b + 5}, $${b + 6})`
  })
  await pool.query(`insert into question_pool (year, kind, prompt, options, line, auto_key) values ${tuples.join(', ')}`, values)
}
