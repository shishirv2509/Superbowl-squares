import type { PoolClient } from 'pg'
import { audit } from './audit'
import { newToken } from './auth'
import { GameError } from './errors'
import { QUARTERS, withTx, type Db } from './tx'

export type Team = { key: string; name: string; abbr: string; color: string; color2: string; logoKey: string | null }
export type SeasonInput = {
  name: string
  teamA: Team
  teamB: Team
  kickoffAt: Date
  squaresPerPlayer: number
  buyInCents: number
  payoutCents: Record<'Q1' | 'Q2' | 'Q3' | 'FINAL' | 'TRIVIA', number>
  autolockEnabled?: boolean
}
export type SeasonPatch = Partial<SeasonInput>

const COLUMNS: Record<keyof SeasonInput, string> = {
  name: 'name',
  teamA: 'team_a',
  teamB: 'team_b',
  kickoffAt: 'kickoff_at',
  squaresPerPlayer: 'squares_per_player',
  buyInCents: 'buy_in_cents',
  payoutCents: 'payout_cents',
  autolockEnabled: 'autolock_enabled',
}

const jsonKeys = new Set(['teamA', 'teamB', 'payoutCents'])
const dbValue = (key: string, v: unknown) => (jsonKeys.has(key) ? JSON.stringify(v) : v)

function validateInput(i: SeasonPatch): void {
  if (i.name !== undefined && !i.name.trim()) throw new GameError('INVALID', 'Season name required')
  if (i.squaresPerPlayer !== undefined && (!Number.isInteger(i.squaresPerPlayer) || i.squaresPerPlayer < 1))
    throw new GameError('INVALID', 'squaresPerPlayer must be a positive integer')
  if (i.buyInCents !== undefined && (!Number.isInteger(i.buyInCents) || i.buyInCents < 0))
    throw new GameError('INVALID', 'buyInCents must be a non-negative integer')
  if (i.kickoffAt !== undefined && Number.isNaN(i.kickoffAt.getTime()))
    throw new GameError('INVALID', 'Invalid kickoff time')
  if (i.teamA && i.teamB && i.teamA.key === i.teamB.key) throw new GameError('INVALID', 'teamA and teamB must be different teams')
}

function cleanName(raw: string): { name: string; key: string } {
  const name = String(raw).trim()
  if (name.length < 1 || name.length > 20) throw new GameError('INVALID', 'Name must be 1-20 characters')
  return { name, key: name.toLowerCase() }
}

export async function lockSeason(c: PoolClient, seasonId: number) {
  const { rows } = await c.query(`select * from seasons where id = $1 for update`, [seasonId])
  if (!rows[0]) throw new GameError('NOT_FOUND', 'Season not found')
  return rows[0]
}

async function warningsFor(c: { query: PoolClient['query'] }, seasonId: number): Promise<string[]> {
  const { rows } = await c.query(
    `select s.squares_per_player as cap, (select count(*)::int from players p where p.season_id = s.id) as n
     from seasons s where s.id = $1`, [seasonId])
  if (!rows[0]) throw new GameError('NOT_FOUND', 'Season not found')
  const cap = Number(rows[0].cap)
  const n = Number(rows[0].n)
  const total = n * cap
  if (total === 100) return []
  return [`${n} players x ${cap} squares each = ${total} squares; the board has 100, so it will ${total < 100 ? 'not fill' : 'be over-subscribed'}.`]
}

export async function seasonWarnings(db: Db, seasonId: number): Promise<string[]> {
  const client = (await db.pool.connect()) as unknown as PoolClient
  try { return await warningsFor(client, seasonId) } finally { client.release() }
}

export async function createSeason(db: Db, input: SeasonInput): Promise<{ id: number; warnings: string[] }> {
  validateInput(input)
  return withTx(db, async (c) => {
    const { rows } = await c.query(
      `insert into seasons (name, team_a, team_b, kickoff_at, squares_per_player, buy_in_cents, payout_cents, autolock_enabled)
       values ($1, $2::jsonb, $3::jsonb, $4, $5, $6, $7::jsonb, $8) returning id`,
      [input.name.trim(), JSON.stringify(input.teamA), JSON.stringify(input.teamB), input.kickoffAt,
        input.squaresPerPlayer, input.buyInCents, JSON.stringify(input.payoutCents), input.autolockEnabled ?? true])
    const id = Number(rows[0].id)
    for (const q of QUARTERS) await c.query(`insert into boards (season_id, quarter) values ($1, $2)`, [id, q])
    await audit(c, { seasonId: id, actor: 'admin', action: 'season.create', subject: input.name.trim(), new: input })
    return { id, warnings: await warningsFor(c, id) }
  })
}

/**
 * Drawn trivia questions have the team names baked into their prompts and options, so the teams
 * themselves (key or name, including swapping A and B) are fixed once questions exist. Colors,
 * abbreviations and logos can still change.
 */
async function refuseTeamChangeAfterDraw(c: PoolClient, id: number, season: { team_a: Team; team_b: Team }, patch: SeasonPatch) {
  const changed = (next: Team | undefined, cur: Team) => next !== undefined && (next.key !== cur.key || next.name !== cur.name)
  if (!changed(patch.teamA, season.team_a) && !changed(patch.teamB, season.team_b)) return
  const { rows } = await c.query(`select 1 from season_questions where season_id = $1 limit 1`, [id])
  if (rows.length) throw new GameError('CONFLICT', "Teams can't change after questions are drawn — redraw questions first")
}

export async function updateSeason(db: Db, id: number, patch: SeasonPatch): Promise<{ warnings: string[] }> {
  validateInput(patch)
  return withTx(db, async (c) => {
    const season = await lockSeason(c, id)
    if (season.locked_at) throw new GameError('LOCKED', 'Season is locked')
    await refuseTeamChangeAfterDraw(c, id, season, patch)
    if ((patch.teamA ?? season.team_a).key === (patch.teamB ?? season.team_b).key) throw new GameError('INVALID', 'teamA and teamB must be different teams')
    const keys = (Object.keys(patch) as (keyof SeasonInput)[]).filter((k) => patch[k] !== undefined && k in COLUMNS)
    if (keys.length) {
      const sets = keys.map((k, i) => `${COLUMNS[k]} = $${i + 2}${jsonKeys.has(k) ? '::jsonb' : ''}`)
      await c.query(`update seasons set ${sets.join(', ')} where id = $1`,
        [id, ...keys.map((k) => dbValue(k, k === 'name' ? (patch.name as string).trim() : patch[k]))])
    }
    const previous: Record<string, unknown> = {
      name: season.name, teamA: season.team_a, teamB: season.team_b, kickoffAt: season.kickoff_at,
      squaresPerPlayer: season.squares_per_player, buyInCents: season.buy_in_cents,
      payoutCents: season.payout_cents, autolockEnabled: season.autolock_enabled,
    }
    await audit(c, {
      seasonId: id, actor: 'admin', action: 'season.update',
      old: Object.fromEntries(keys.map((k) => [k, previous[k]])),
      new: Object.fromEntries(keys.map((k) => [k, patch[k]])),
    })
    return { warnings: await warningsFor(c, id) }
  })
}

export async function addPlayer(db: Db, seasonId: number, name: string): Promise<{ id: number; token: string }> {
  const clean = cleanName(name)
  return withTx(db, async (c) => {
    await lockSeason(c, seasonId)
    const dup = await c.query(`select 1 from players where season_id = $1 and name_key = $2`, [seasonId, clean.key])
    if (dup.rows.length) throw new GameError('CONFLICT', 'Name already taken')
    const token = newToken()
    const { rows } = await c.query(
      `insert into players (season_id, name, name_key, token) values ($1, $2, $3, $4) returning id`,
      [seasonId, clean.name, clean.key, token])
    const id = Number(rows[0].id)
    await audit(c, { seasonId, actor: 'admin', action: 'player.add', subject: clean.name, new: { name: clean.name } })
    return { id, token }
  })
}

async function playerRow(c: PoolClient, seasonId: number, playerId: number) {
  const { rows } = await c.query(`select id, name, paid from players where id = $1 and season_id = $2`, [playerId, seasonId])
  if (!rows[0]) throw new GameError('NOT_FOUND', 'Player not found')
  return rows[0] as { id: string; name: string; paid: boolean }
}

export async function removePlayer(db: Db, seasonId: number, playerId: number): Promise<void> {
  await withTx(db, async (c) => {
    const season = await lockSeason(c, seasonId)
    if (season.locked_at) throw new GameError('LOCKED', 'Season is locked')
    const p = await playerRow(c, seasonId, playerId)
    await c.query(`delete from squares where player_id = $1`, [playerId])
    await c.query(`delete from answers where player_id = $1`, [playerId])
    await c.query(`delete from players where id = $1`, [playerId])
    await audit(c, { seasonId, actor: 'admin', action: 'player.remove', subject: p.name, old: { name: p.name, paid: p.paid } })
  })
}

export async function reissueToken(db: Db, seasonId: number, playerId: number): Promise<{ token: string }> {
  return withTx(db, async (c) => {
    await lockSeason(c, seasonId)
    const p = await playerRow(c, seasonId, playerId)
    const token = newToken()
    await c.query(`update players set token = $1 where id = $2`, [token, playerId])
    await audit(c, { seasonId, actor: 'admin', action: 'player.reissue_token', subject: p.name, new: 'reissued' })
    return { token }
  })
}

export async function setPaid(db: Db, seasonId: number, playerId: number, paid: boolean): Promise<void> {
  await withTx(db, async (c) => {
    await lockSeason(c, seasonId)
    const p = await playerRow(c, seasonId, playerId)
    await c.query(`update players set paid = $1 where id = $2`, [paid, playerId])
    await audit(c, { seasonId, actor: 'admin', action: 'player.paid', subject: p.name, old: p.paid, new: paid })
  })
}

export async function copySeason(db: Db, fromSeasonId: number, name: string): Promise<{ id: number }> {
  if (!name.trim()) throw new GameError('INVALID', 'Season name required')
  return withTx(db, async (c) => {
    const src = await lockSeason(c, fromSeasonId)
    const { rows } = await c.query(
      `insert into seasons (name, team_a, team_b, kickoff_at, squares_per_player, buy_in_cents, payout_cents, autolock_enabled)
       values ($1, $2::jsonb, $3::jsonb, $4, $5, $6, $7::jsonb, $8) returning id`,
      [name.trim(), JSON.stringify(src.team_a), JSON.stringify(src.team_b), src.kickoff_at, src.squares_per_player,
        src.buy_in_cents, JSON.stringify(src.payout_cents), src.autolock_enabled])
    const id = Number(rows[0].id)
    for (const q of QUARTERS) await c.query(`insert into boards (season_id, quarter) values ($1, $2)`, [id, q])
    const names = await c.query(`select name, name_key from players where season_id = $1 order by id`, [fromSeasonId])
    for (const p of names.rows) {
      await c.query(`insert into players (season_id, name, name_key, token) values ($1, $2, $3, $4)`,
        [id, p.name, p.name_key, newToken()])
    }
    await audit(c, { seasonId: id, actor: 'admin', action: 'season.copy', subject: name.trim(),
      new: { copiedFrom: fromSeasonId, players: names.rows.length } })
    return { id }
  })
}
