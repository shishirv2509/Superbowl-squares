import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { makeTestDb } from './helpers/testdb'
import { GameError } from '../netlify/lib/errors'
import { addPlayer, createSeason } from '../netlify/lib/seasons'
import { claimSquare, releaseSquare } from '../netlify/lib/squares'

let t: Awaited<ReturnType<typeof makeTestDb>>
const pool = () => t.db.pool as unknown as Pool
const team = (k: string) => ({ key: k, name: k, abbr: k, color: '#000', color2: '#fff', logoKey: null })

async function season(squaresPerPlayer = 5, players = 1) {
  const { id } = await createSeason(t.db, {
    name: 'S', teamA: team('a'), teamB: team('b'), kickoffAt: new Date('2027-02-14T23:30:00Z'),
    squaresPerPlayer, buyInCents: 2000,
    payoutCents: { Q1: 10000, Q2: 20000, Q3: 10000, FINAL: 40000, TRIVIA: 20000 },
  })
  const ids: number[] = []
  for (let i = 0; i < players; i++) ids.push((await addPlayer(t.db, id, `P${i}`)).id)
  return { seasonId: id, ids }
}
const squareCount = async (seasonId: number, quarter = 'Q1') =>
  Number((await pool().query(
    `select count(*) n from squares s join boards b on b.id = s.board_id where b.season_id = $1 and b.quarter = $2`,
    [seasonId, quarter])).rows[0].n)
const codes = (rs: PromiseSettledResult<unknown>[]) =>
  rs.map((r) => (r.status === 'rejected' ? (r.reason as GameError).code : 'OK'))
const rejectsWith = async (p: Promise<unknown>, code: string) => {
  const err = await p.then(() => null, (e) => e)
  expect(err).toBeInstanceOf(GameError)
  expect((err as GameError).code).toBe(code)
}

beforeAll(async () => { t = await makeTestDb() })
afterAll(async () => { await t.stop() })

describe('squares', () => {
  it('30 parallel claims of one cell: exactly one wins, 29 TAKEN', async () => {
    const { seasonId, ids } = await season(5, 30)
    const rs = await Promise.allSettled(ids.map((p) => claimSquare(t.db, p, 'Q1', 3, 4)))
    const c = codes(rs)
    expect(c.filter((x) => x === 'OK')).toHaveLength(1)
    expect(c.filter((x) => x === 'TAKEN')).toHaveLength(29)
    expect(await squareCount(seasonId)).toBe(1)
  })

  it('one player firing 10 parallel claims with cap 5 ends with 5 squares and 5 CAP errors', async () => {
    const { seasonId, ids } = await season(5, 1)
    const rs = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => claimSquare(t.db, ids[0], 'Q1', 0, i)))
    const c = codes(rs)
    expect(c.filter((x) => x === 'OK')).toHaveLength(5)
    expect(c.filter((x) => x === 'CAP')).toHaveLength(5)
    expect(await squareCount(seasonId)).toBe(5)
  })

  it('the cap is per board', async () => {
    const { seasonId, ids } = await season(2, 1)
    await claimSquare(t.db, ids[0], 'Q1', 0, 0)
    await claimSquare(t.db, ids[0], 'Q1', 0, 1)
    await rejectsWith(claimSquare(t.db, ids[0], 'Q1', 0, 2), 'CAP')
    await claimSquare(t.db, ids[0], 'Q2', 0, 0)
    expect(await squareCount(seasonId, 'Q2')).toBe(1)
  })

  it('claim after lock throws LOCKED and writes nothing', async () => {
    const { seasonId, ids } = await season()
    await pool().query(`update seasons set locked_at = now() where id = $1`, [seasonId])
    await rejectsWith(claimSquare(t.db, ids[0], 'Q1', 1, 1), 'LOCKED')
    expect(await squareCount(seasonId)).toBe(0)
  })

  it('release after lock throws LOCKED and keeps the square', async () => {
    const { seasonId, ids } = await season()
    await claimSquare(t.db, ids[0], 'Q1', 1, 1)
    await pool().query(`update seasons set locked_at = now() where id = $1`, [seasonId])
    await rejectsWith(releaseSquare(t.db, ids[0], 'Q1', 1, 1), 'LOCKED')
    expect(await squareCount(seasonId)).toBe(1)
  })

  it("releasing another player's square throws FORBIDDEN and keeps it", async () => {
    const { seasonId, ids } = await season(5, 2)
    await claimSquare(t.db, ids[0], 'Q1', 2, 2)
    await rejectsWith(releaseSquare(t.db, ids[1], 'Q1', 2, 2), 'FORBIDDEN')
    expect(await squareCount(seasonId)).toBe(1)
  })

  it('releasing an unclaimed square throws NOT_FOUND', async () => {
    const { ids } = await season()
    await rejectsWith(releaseSquare(t.db, ids[0], 'Q1', 2, 2), 'NOT_FOUND')
  })

  it('a released square can be claimed by someone else', async () => {
    const { seasonId, ids } = await season(5, 2)
    await claimSquare(t.db, ids[0], 'Q1', 5, 5)
    await releaseSquare(t.db, ids[0], 'Q1', 5, 5)
    await claimSquare(t.db, ids[1], 'Q1', 5, 5)
    const { rows } = await pool().query(`select player_id from squares s join boards b on b.id = s.board_id where b.season_id = $1`, [seasonId])
    expect(rows.map((r) => Number(r.player_id))).toEqual([ids[1]])
  })

  it('rejects invalid cells and quarters with INVALID', async () => {
    const { seasonId, ids } = await season()
    await rejectsWith(claimSquare(t.db, ids[0], 'Q1', 10, 0), 'INVALID')
    await rejectsWith(claimSquare(t.db, ids[0], 'Q1', 0, -1), 'INVALID')
    await rejectsWith(claimSquare(t.db, ids[0], 'Q1', 1.5, 0), 'INVALID')
    await rejectsWith(claimSquare(t.db, ids[0], 'Q9' as never, 0, 0), 'INVALID')
    await rejectsWith(releaseSquare(t.db, ids[0], 'Q1', 10, 0), 'INVALID')
    expect(await squareCount(seasonId)).toBe(0)
  })

  it('unknown player throws NOT_FOUND', async () => {
    await rejectsWith(claimSquare(t.db, 999999999, 'Q1', 0, 0), 'NOT_FOUND')
  })
})
