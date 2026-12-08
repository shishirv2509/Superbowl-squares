import { randomInt } from 'node:crypto'
import type { PoolClient } from 'pg'
import { audit } from './audit'
import { GameError } from './errors'
import type { PoolQuestion } from './question-pool'
import { rankPlayers, scoreAnswer } from './rules/trivia'
import { lockSeason } from './seasons'
import { withTx, type Db } from './tx'

export { seedPool } from './question-pool'

const SCORED = 20

type QRow = {
  id: string | number; season_id: string | number; position: number; kind: 'mc' | 'ou' | 'num'
  options: { key: string }[] | null; is_tiebreak: boolean; voided: boolean; correct: string | null
}

function shuffle<T>(items: T[]): T[] {
  const a = [...items]
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

function fillTeams<T>(value: T, a: string, b: string): T {
  const s = JSON.stringify(value).replaceAll('{A}', () => JSON.stringify(a).slice(1, -1)).replaceAll('{B}', () => JSON.stringify(b).slice(1, -1))
  return JSON.parse(s) as T
}

function checkValue(q: Pick<QRow, 'kind' | 'options'>, value: unknown): string {
  const v = typeof value === 'string' ? value : ''
  const ok =
    q.kind === 'mc' ? (q.options ?? []).some((o) => o.key === v)
    : q.kind === 'ou' ? v === 'over' || v === 'under'
    : /^\d+$/.test(v)
  if (!ok) throw new GameError('INVALID', 'Invalid answer')
  return v
}

async function insertQuestion(
  c: PoolClient, seasonId: number, position: number, q: PoolQuestion, isTiebreak: boolean, a: string, b: string,
) {
  const filled = fillTeams(q, a, b)
  await c.query(
    `insert into season_questions (season_id, position, kind, prompt, options, line, auto_key, is_tiebreak)
     values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
    [seasonId, position, filled.kind, filled.prompt, filled.options === null ? null : JSON.stringify(filled.options),
      filled.line ?? null, filled.autoKey ?? null, isTiebreak],
  )
}

const AUTO_KEYS = ['WINNER', 'HALFTIME_LEADER', 'TOTAL_OU', 'MARGIN_BAND']

function validateCustom(q: PoolQuestion): void {
  const bad = (m: string): never => { throw new GameError('INVALID', m) }
  if (!q || typeof q.prompt !== 'string' || !q.prompt.trim()) bad('Question prompt required')
  if (q.kind !== 'mc' && q.kind !== 'ou' && q.kind !== 'num') bad('Unknown question kind')
  if (q.kind === 'ou') {
    if (!(typeof q.line === 'number' && Math.abs(q.line % 1) === 0.5)) bad('Over/under line must end in .5')
  }
  if (q.kind !== 'mc' && q.options != null) bad('Only multiple choice questions have options')
  let opts: Record<string, unknown>[] = []
  if (q.kind === 'mc') {
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 5) bad('Multiple choice needs 2-5 options')
    opts = q.options as Record<string, unknown>[]
    const keys = new Set<string>()
    for (const o of opts) {
      const key = o && typeof o.key === 'string' ? o.key.trim() : ''
      if (!key) bad('Every option needs a key')
      if (keys.has(key)) bad('Option keys must be unique')
      keys.add(key)
      if (typeof o.label !== 'string' || !o.label.trim()) bad('Every option needs a label')
    }
  }
  if (q.autoKey === undefined || q.autoKey === null) return
  if (!AUTO_KEYS.includes(q.autoKey)) bad('Unknown auto key')
  if (q.autoKey === 'TOTAL_OU' && q.kind !== 'ou') bad('TOTAL_OU needs an over/under question')
  if (q.autoKey !== 'TOTAL_OU' && q.kind !== 'mc') bad(`${q.autoKey} needs a multiple choice question`)
  if (q.autoKey === 'WINNER' || q.autoKey === 'HALFTIME_LEADER') {
    const keys = opts.map((o) => o.key).sort().join(',')
    if (keys !== 'A,B') bad(`${q.autoKey} options must be keyed exactly A and B`)
  }
  if (q.autoKey === 'MARGIN_BAND') {
    for (const o of opts) {
      if (typeof o.min !== 'number' || !(o.max === null || typeof o.max === 'number')) bad('MARGIN_BAND options need numeric min and max (max may be null)')
    }
  }
}

async function seasonOpen(c: PoolClient, seasonId: number) {
  const season = await lockSeason(c, seasonId)
  if (season.locked_at) throw new GameError('LOCKED', 'Season is locked')
  return season as { year?: number; kickoff_at: Date; team_a: { name: string }; team_b: { name: string } }
}

const poolRow = (r: { kind: PoolQuestion['kind']; prompt: string; options: unknown[] | null; line: string | null; auto_key: PoolQuestion['autoKey'] | null }): PoolQuestion => ({
  kind: r.kind, prompt: r.prompt, options: r.options, line: r.line === null ? undefined : Number(r.line), autoKey: r.auto_key ?? undefined,
})

export async function drawQuestions(db: Db, seasonId: number): Promise<void> {
  await withTx(db, async (c) => {
    const season = await seasonOpen(c, seasonId)
    const year = new Date(season.kickoff_at).getUTCFullYear()
    const { rows } = await c.query(`select * from question_pool where year = $1 and kind in ('mc','ou','num')`, [year])
    const scored = rows.filter((r) => r.kind !== 'num')
    const ties = rows.filter((r) => r.kind === 'num')
    if (scored.length < SCORED || ties.length < 1) throw new GameError('INVALID', 'Question pool is too small')
    await c.query(`delete from season_questions where season_id = $1`, [seasonId])
    const picked = shuffle(scored).slice(0, SCORED)
    const [tie] = shuffle(ties)
    const a = season.team_a.name, b = season.team_b.name
    for (let i = 0; i < picked.length; i++) await insertQuestion(c, seasonId, i + 1, poolRow(picked[i]), false, a, b)
    await insertQuestion(c, seasonId, SCORED + 1, poolRow(tie), true, a, b)
    await audit(c, { seasonId, actor: 'admin', action: 'trivia.draw', new: { count: SCORED + 1 } })
  })
}

export async function swapQuestion(
  db: Db, seasonId: number, position: number, source: { poolQuestionId: number } | { custom: PoolQuestion },
): Promise<void> {
  await withTx(db, async (c) => {
    const season = await seasonOpen(c, seasonId)
    const { rows: cur } = await c.query(`select * from season_questions where season_id = $1 and position = $2`, [seasonId, position])
    if (!cur[0]) throw new GameError('NOT_FOUND', 'No question at that position')
    let q: PoolQuestion
    if ('poolQuestionId' in source) {
      const { rows } = await c.query(`select * from question_pool where id = $1`, [source.poolQuestionId])
      if (!rows[0]) throw new GameError('NOT_FOUND', 'Pool question not found')
      q = poolRow(rows[0])
    } else {
      q = source.custom
      validateCustom(q)
    }
    const isTie = cur[0].is_tiebreak as boolean
    if (isTie !== (q.kind === 'num')) throw new GameError('INVALID', isTie ? 'Tie-break must be a numeric question' : 'Scored questions cannot be numeric')
    await c.query(`delete from season_questions where id = $1`, [cur[0].id])
    await insertQuestion(c, seasonId, position, q, isTie, season.team_a.name, season.team_b.name)
    await audit(c, { seasonId, actor: 'admin', action: 'trivia.swap', subject: String(position), old: { prompt: cur[0].prompt }, new: { prompt: q.prompt } })
  })
}

export async function saveAnswer(db: Db, playerId: number, seasonQuestionId: number, value: string): Promise<void> {
  await withTx(db, async (c) => {
    const { rows } = await c.query(
      `select q.*, p.season_id as player_season from season_questions q, players p
       where q.id = $1 and p.id = $2`, [seasonQuestionId, playerId])
    const row = rows[0]
    if (!row || String(row.player_season) !== String(row.season_id)) throw new GameError('NOT_FOUND', 'Question not found')
    const season = await lockSeason(c, Number(row.season_id))
    if (season.locked_at) throw new GameError('LOCKED', 'Season is locked')
    const v = checkValue(row, value)
    await c.query(
      `insert into answers (season_question_id, player_id, value) values ($1, $2, $3)
       on conflict (season_question_id, player_id) do update set value = excluded.value`,
      [seasonQuestionId, playerId, v])
  })
}

async function questionOf(c: PoolClient, seasonId: number, id: number): Promise<QRow & { prompt: string }> {
  const { rows } = await c.query(`select * from season_questions where id = $1 and season_id = $2`, [id, seasonId])
  if (!rows[0]) throw new GameError('NOT_FOUND', 'Question not found')
  return rows[0]
}

export async function setCorrect(db: Db, seasonId: number, seasonQuestionId: number, correct: string): Promise<void> {
  await withTx(db, async (c) => {
    await lockSeason(c, seasonId)
    const q = await questionOf(c, seasonId, seasonQuestionId)
    const v = checkValue(q, correct)
    await c.query(`update season_questions set correct = $2 where id = $1`, [seasonQuestionId, v])
    await audit(c, { seasonId, actor: 'admin', action: 'trivia.correct', subject: String(q.position), old: q.correct, new: v })
  })
}

export async function voidQuestion(db: Db, seasonId: number, seasonQuestionId: number): Promise<void> {
  await withTx(db, async (c) => {
    await lockSeason(c, seasonId)
    const q = await questionOf(c, seasonId, seasonQuestionId)
    await c.query(`update season_questions set voided = true where id = $1`, [seasonQuestionId])
    await audit(c, { seasonId, actor: 'admin', action: 'trivia.void', subject: String(q.position), old: q.voided, new: true })
  })
}

export async function leaderboard(
  db: Db, seasonId: number,
): Promise<{ id: number; name: string; points: number; rank: number; winner: boolean }[]> {
  const pool = db.pool as unknown as { query: PoolClient['query'] }
  const players = (await pool.query(`select id, name from players where season_id = $1 order by id`, [seasonId])).rows
  const questions: QRow[] = (await pool.query(`select * from season_questions where season_id = $1`, [seasonId])).rows
  const answers = (await pool.query(
    `select a.season_question_id, a.player_id, a.value from answers a
     join season_questions q on q.id = a.season_question_id where q.season_id = $1`, [seasonId])).rows
  const given = new Map<string, string>()
  for (const a of answers) given.set(`${a.season_question_id}:${a.player_id}`, a.value)
  const tie = questions.find((q) => q.is_tiebreak)
  const actual = tie?.correct != null ? Number(tie.correct) : null
  const rows = players.map((p) => {
    let points = 0
    for (const q of questions) {
      if (q.is_tiebreak) continue
      points += scoreAnswer(q, given.get(`${q.id}:${p.id}`) ?? null)
    }
    const tv = tie ? given.get(`${tie.id}:${p.id}`) : undefined
    return { id: Number(p.id), points, tiebreak: tv === undefined ? null : Number(tv) }
  })
  const names = new Map(players.map((p) => [Number(p.id), p.name as string]))
  return rankPlayers(rows, actual).map((r) => ({ ...r, name: names.get(r.id) as string }))
}
