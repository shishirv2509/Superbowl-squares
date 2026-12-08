import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { makeTestDb } from './helpers/testdb'
import { withTx } from '../netlify/lib/tx'
import { GameError } from '../netlify/lib/errors'

let t: Awaited<ReturnType<typeof makeTestDb>>
const pool = () => t.db.pool as unknown as Pool

const team = { key: 'x', name: 'X', abbr: 'X', color: '#000', color2: '#fff', logoKey: 'x' }

async function seed() {
  const { rows: s } = await pool().query(
    `insert into seasons (name, team_a, team_b, kickoff_at, squares_per_player, buy_in_cents, payout_cents)
     values ('S', $1, $1, now(), 5, 1000, '{"Q1":1,"Q2":1,"Q3":1,"FINAL":1,"TRIVIA":1}') returning id`,
    [JSON.stringify(team)],
  )
  const seasonId = s[0].id
  const { rows: b } = await pool().query(
    `insert into boards (season_id, quarter) values ($1, 'Q1') returning id`, [seasonId])
  const { rows: p } = await pool().query(
    `insert into players (season_id, name, name_key, token) values ($1, 'Mike', 'mike', $2) returning id`,
    [seasonId, `tok-${Math.random()}`])
  return { seasonId, boardId: b[0].id, playerId: p[0].id }
}

beforeAll(async () => { t = await makeTestDb() })
afterAll(async () => { await t.stop() })

describe('schema', () => {
  it('rejects duplicate squares', async () => {
    const { boardId, playerId } = await seed()
    const ins = () => pool().query(
      'insert into squares (board_id,row_idx,col_idx,player_id) values ($1,0,0,$2)', [boardId, playerId])
    await ins()
    await expect(ins()).rejects.toMatchObject({ code: '23505' })
  })

  it('rejects players with the same name_key in a season', async () => {
    const { seasonId } = await seed()
    await expect(pool().query(
      `insert into players (season_id, name, name_key, token) values ($1, 'mike', 'mike', 'other-token')`,
      [seasonId])).rejects.toMatchObject({ code: '23505' })
  })

  it('rejects row_idx outside 0-9', async () => {
    const { boardId, playerId } = await seed()
    await expect(pool().query(
      'insert into squares (board_id,row_idx,col_idx,player_id) values ($1,10,0,$2)', [boardId, playerId],
    )).rejects.toMatchObject({ code: '23514' })
  })

  it('cascades player deletion to squares', async () => {
    const { boardId, playerId } = await seed()
    await pool().query('insert into squares (board_id,row_idx,col_idx,player_id) values ($1,1,1,$2)', [boardId, playerId])
    await pool().query('delete from players where id=$1', [playerId])
    const { rows } = await pool().query('select 1 from squares where board_id=$1', [boardId])
    expect(rows).toHaveLength(0)
  })
})

describe('withTx', () => {
  it('rolls back when the callback throws', async () => {
    const { seasonId } = await seed()
    await expect(withTx(t.db, async (c) => {
      await c.query(`insert into players (season_id, name, name_key, token) values ($1,'Zed','zed','tz')`, [seasonId])
      throw new GameError('INVALID', 'boom')
    })).rejects.toBeInstanceOf(GameError)
    const { rows } = await pool().query(`select 1 from players where name_key='zed'`)
    expect(rows).toHaveLength(0)
  })

  it('commits on success', async () => {
    const { seasonId } = await seed()
    await withTx(t.db, (c) => c.query(
      `insert into players (season_id, name, name_key, token) values ($1,'Amy','amy','ta')`, [seasonId]))
    const { rows } = await pool().query(`select 1 from players where name_key='amy'`)
    expect(rows).toHaveLength(1)
  })
})
