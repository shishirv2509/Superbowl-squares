import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { makeTestDb } from './helpers/testdb'
import { GameError } from '../netlify/lib/errors'
import { playerByToken } from '../netlify/lib/auth'
import {
  addPlayer, copySeason, createSeason, reissueToken, removePlayer, seasonWarnings, setPaid, updateSeason,
  type SeasonInput,
} from '../netlify/lib/seasons'

let t: Awaited<ReturnType<typeof makeTestDb>>
const pool = () => t.db.pool as unknown as Pool
const team = (k: string) => ({ key: k, name: k, abbr: k, color: '#000', color2: '#fff', logoKey: null })
const input = (over: Partial<SeasonInput> = {}): SeasonInput => ({
  name: 'S', teamA: team('a'), teamB: team('b'), kickoffAt: new Date('2027-02-14T23:30:00Z'),
  squaresPerPlayer: 5, buyInCents: 2000,
  payoutCents: { Q1: 10000, Q2: 20000, Q3: 10000, FINAL: 40000, TRIVIA: 20000 }, ...over,
})
const rejectsWith = async (p: Promise<unknown>, code: string) => {
  const err = await p.then(() => null, (e) => e)
  expect(err).toBeInstanceOf(GameError)
  expect((err as GameError).code).toBe(code)
}
const count = async (sql: string, args: unknown[]) => Number((await pool().query(sql, args)).rows[0].n)
const auditCount = (id: number) => count(`select count(*) n from audit_log where season_id = $1`, [id])

beforeAll(async () => { t = await makeTestDb() })
afterAll(async () => { await t.stop() })

describe('seasons', () => {
  it('createSeason makes exactly four boards and one audit row', async () => {
    const { id } = await createSeason(t.db, input())
    expect(await count(`select count(*) n from boards where season_id = $1`, [id])).toBe(4)
    expect(await auditCount(id)).toBe(1)
  })

  it('warns when players x cap is not 100', async () => {
    const { id } = await createSeason(t.db, input())
    for (let i = 0; i < 20; i++) await addPlayer(t.db, id, `P${i}`)
    expect(await seasonWarnings(t.db, id)).toEqual([])
    const { id: id2 } = await createSeason(t.db, input())
    for (let i = 0; i < 19; i++) await addPlayer(t.db, id2, `P${i}`)
    const w = await seasonWarnings(t.db, id2)
    expect(w).toHaveLength(1)
    expect(w[0]).toContain('95')
  })

  it('updateSeason changes settings, audits, and rejects after lock', async () => {
    const { id } = await createSeason(t.db, input())
    await updateSeason(t.db, id, { name: 'Renamed', squaresPerPlayer: 4 })
    const row = (await pool().query(`select name, squares_per_player from seasons where id = $1`, [id])).rows[0]
    expect(row).toEqual({ name: 'Renamed', squares_per_player: 4 })
    expect(await auditCount(id)).toBe(2)
    await pool().query(`update seasons set locked_at = now() where id = $1`, [id])
    await rejectsWith(updateSeason(t.db, id, { name: 'X' }), 'LOCKED')
  })

  it('refuses team changes once trivia questions are drawn; colors, abbr and logos still change (final review C2)', async () => {
    const { id } = await createSeason(t.db, input())
    await updateSeason(t.db, id, { teamA: team('c') }) // no questions yet: free to change
    await pool().query(
      `insert into season_questions (season_id, position, kind, prompt, is_tiebreak) values ($1, 1, 'num', 'Points by c?', true)`, [id])
    const conflict = async (patch: Parameters<typeof updateSeason>[2]) => {
      const err = await updateSeason(t.db, id, patch).then(() => null, (e) => e)
      expect(err).toBeInstanceOf(GameError)
      expect(err.code).toBe('CONFLICT')
      expect(err.message).toBe("Teams can't change after questions are drawn, because the questions name the teams. Colors and logos can still change. To use different teams, start a new season.")
    }
    await conflict({ teamA: team('d') }) // different key
    await conflict({ teamB: { ...team('b'), name: 'Renamed' } }) // same key, new name
    await conflict({ teamA: team('b'), teamB: team('c') }) // swap A and B
    await updateSeason(t.db, id, { teamA: { ...team('c'), color: '#123456', color2: '#abcdef', abbr: 'CC' }, teamB: team('b'), name: 'Ok' })
    const row = (await pool().query(`select name, team_a from seasons where id = $1`, [id])).rows[0]
    expect(row).toMatchObject({ name: 'Ok', team_a: { key: 'c', name: 'c', color: '#123456', color2: '#abcdef', abbr: 'CC' } })
  })
})

describe('players', () => {
  it('rejects duplicate names case-insensitively after trim, and bad lengths', async () => {
    const { id } = await createSeason(t.db, input())
    await addPlayer(t.db, id, 'Mike')
    await rejectsWith(addPlayer(t.db, id, ' mike '), 'CONFLICT')
    await rejectsWith(addPlayer(t.db, id, '   '), 'INVALID')
    await rejectsWith(addPlayer(t.db, id, 'x'.repeat(21)), 'INVALID')
    const p = await addPlayer(t.db, id, '  Zed  ')
    expect((await pool().query(`select name from players where id = $1`, [p.id])).rows[0].name).toBe('Zed')
  })

  it('reissueToken swaps tokens and leaks neither into the audit log', async () => {
    const { id } = await createSeason(t.db, input())
    const p = await addPlayer(t.db, id, 'Mike')
    const { token } = await reissueToken(t.db, id, p.id)
    await rejectsWith(playerByToken(t.db, p.token, '1.1.1.1'), 'NOT_FOUND')
    expect((await playerByToken(t.db, token, '1.1.1.1')).id).toBe(p.id)
    const rows = (await pool().query(`select * from audit_log where season_id = $1`, [id])).rows
    const dump = JSON.stringify(rows)
    expect(dump).not.toContain(p.token)
    expect(dump).not.toContain(token)
    expect(rows.find((r) => r.action === 'player.reissue_token').new).toBe('reissued')
  })

  it('removePlayer deletes squares and answers before lock, and throws LOCKED after', async () => {
    const { id } = await createSeason(t.db, input())
    const a = await addPlayer(t.db, id, 'A')
    const b = await addPlayer(t.db, id, 'B')
    const board = (await pool().query(`select id from boards where season_id = $1 and quarter = 'Q1'`, [id])).rows[0].id
    await pool().query(`insert into squares (board_id, row_idx, col_idx, player_id) values ($1,0,0,$2),($1,0,1,$3)`, [board, a.id, b.id])
    const q = (await pool().query(
      `insert into season_questions (season_id, position, kind, prompt) values ($1,1,'num','q') returning id`, [id])).rows[0].id
    await pool().query(`insert into answers values ($1,$2,'1'),($1,$3,'2')`, [q, a.id, b.id])
    const before = await auditCount(id)
    await removePlayer(t.db, id, a.id)
    expect(await count(`select count(*) n from squares where board_id = $1`, [board])).toBe(1)
    expect(await count(`select count(*) n from answers where season_question_id = $1`, [q])).toBe(1)
    expect(await count(`select count(*) n from players where id = $1`, [a.id])).toBe(0)
    expect(await auditCount(id)).toBe(before + 1)
    await pool().query(`update seasons set locked_at = now() where id = $1`, [id])
    await rejectsWith(removePlayer(t.db, id, b.id), 'LOCKED')
    expect(await count(`select count(*) n from squares where board_id = $1`, [board])).toBe(1)
  })

  it('setPaid toggles and audits; every mutation writes one audit row', async () => {
    const { id } = await createSeason(t.db, input())
    const p = await addPlayer(t.db, id, 'A')
    await setPaid(t.db, id, p.id, true)
    expect((await pool().query(`select paid from players where id = $1`, [p.id])).rows[0].paid).toBe(true)
    await reissueToken(t.db, id, p.id)
    expect(await auditCount(id)).toBe(4) // create, add, paid, reissue
  })

  it('rejects a player from another season', async () => {
    const s1 = await createSeason(t.db, input())
    const s2 = await createSeason(t.db, input())
    const p = await addPlayer(t.db, s1.id, 'A')
    await rejectsWith(setPaid(t.db, s2.id, p.id, true), 'NOT_FOUND')
  })
})

describe('copySeason', () => {
  it('copies settings and names with fresh tokens', async () => {
    const src = await createSeason(t.db, input({ squaresPerPlayer: 4, buyInCents: 500 }))
    const a = await addPlayer(t.db, src.id, 'Ann')
    await addPlayer(t.db, src.id, 'Bo')
    const { id } = await copySeason(t.db, src.id, 'Next year')
    const s = (await pool().query(`select * from seasons where id = $1`, [id])).rows[0]
    expect(s.name).toBe('Next year')
    expect(s.squares_per_player).toBe(4)
    expect(s.buy_in_cents).toBe(500)
    expect(s.locked_at).toBeNull()
    expect(await count(`select count(*) n from boards where season_id = $1`, [id])).toBe(4)
    const copied = (await pool().query(`select name, token, paid from players where season_id = $1 order by name`, [id])).rows
    expect(copied.map((r) => r.name)).toEqual(['Ann', 'Bo'])
    expect(copied.every((r) => r.paid === false)).toBe(true)
    const orig = (await pool().query(`select token from players where id = $1`, [a.id])).rows[0].token
    expect(copied[0].token).not.toBe(orig)
    expect(await auditCount(id)).toBe(1)
  })
})
