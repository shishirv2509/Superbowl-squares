import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { makeTestDb } from './helpers/testdb'
import { createSeason } from '../netlify/lib/seasons'
import { runTick, config } from '../netlify/functions/tick'
import type { FeedSnapshot, ScoreFeed } from '../netlify/lib/scorefeed/types'

let t: Awaited<ReturnType<typeof makeTestDb>>
const pool = () => t.db.pool as unknown as Pool
const team = (k: string) => ({ key: k, name: k, abbr: k, color: '#000', color2: '#fff', logoKey: null })
const NOW = new Date('2099-02-14T23:00:00Z')
const min = (n: number) => new Date(NOW.getTime() + n * 60_000)

async function season(teamA: string, teamB: string, kickoffAt: Date, autolockEnabled = false) {
  const { id } = await createSeason(t.db, {
    name: `${teamA}-${teamB}`, teamA: team(teamA), teamB: team(teamB), kickoffAt, squaresPerPlayer: 5, buyInCents: 2000,
    payoutCents: { Q1: 10000, Q2: 20000, Q3: 10000, FINAL: 40000, TRIVIA: 20000 }, autolockEnabled,
  })
  return id
}
const scoreRows = async (id: number) =>
  (await pool().query(`select quarter, team_a, team_b, source from scores where season_id = $1 order by quarter`, [id])).rows
const auditN = async (id: number, action: string) =>
  Number((await pool().query(`select count(*) n from audit_log where season_id = $1 and action = $2`, [id, action])).rows[0].n)
const final: FeedSnapshot = { status: 'final', period: 4, periods: [{ a: 3, b: 0 }, { a: 7, b: 7 }, { a: 0, b: 3 }, { a: 7, b: 3 }] }
const feedOf = (fn: ScoreFeed['getSnapshot']): ScoreFeed => ({ getSnapshot: vi.fn(fn) })

beforeAll(async () => { t = await makeTestDb() })
afterAll(async () => { await t.stop() })

describe('tick config', () => {
  it('runs every minute', () => { expect(config.schedule).toBe('* * * * *') })
})

describe('runTick', () => {
  it('records feed scores for a season whose kickoff is within 15 minutes', async () => {
    const id = await season('SEA', 'DAL', min(10))
    const feed = feedOf(async (a, b) => (a === 'SEA' && b === 'DAL' ? final : null))
    await runTick(t.db, NOW, feed)
    expect((await scoreRows(id)).map((r) => r.quarter)).toEqual(['FINAL', 'Q1', 'Q2', 'Q3'])
  })

  it('does not poll before the 15-minute window or after a FINAL score exists', async () => {
    const early = await season('AAA', 'BBB', min(16))
    const done = await season('CCC', 'DDD', min(-60))
    await pool().query(`insert into scores (season_id, quarter, team_a, team_b, source) values ($1, 'FINAL', 1, 0, 'manual')`, [done])
    const feed = feedOf(async () => final)
    await runTick(t.db, NOW, feed)
    const asked = (feed.getSnapshot as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(asked).not.toContain('AAA')
    expect(asked).not.toContain('CCC')
    const stale = await season('OLD', 'OLE', min(-13 * 60))
    await runTick(t.db, NOW, feed)
    expect((feed.getSnapshot as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])).not.toContain('OLD')
    expect(await scoreRows(stale)).toEqual([])
    expect(await scoreRows(early)).toEqual([])
  })

  it('a feed error or a null snapshot does not throw and does not stop other seasons', async () => {
    const bad = await season('ERR', 'XXX', min(-5))
    const none = await season('NIL', 'XXX', min(-5))
    const good = await season('OKA', 'OKB', min(-5))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const feed = feedOf(async (a) => {
      if (a === 'ERR') throw new Error('espn down')
      return a === 'OKA' ? final : null
    })
    await expect(runTick(t.db, NOW, feed)).resolves.toBeUndefined()
    expect(log).toHaveBeenCalled()
    log.mockRestore()
    expect(await scoreRows(bad)).toEqual([])
    expect(await scoreRows(none)).toEqual([])
    expect((await scoreRows(good)).length).toBe(4)
  })

  it('a season that fails while recording does not stop later seasons', async () => {
    const first = await season('FA1', 'FB1', min(-5))
    const second = await season('FA2', 'FB2', min(-5))
    // A snapshot that makes the insert fail (int overflow) for the first season only.
    const boom: FeedSnapshot = { status: 'final', period: 4, periods: [{ a: 3e9, b: 0 }, { a: 0, b: 0 }, { a: 0, b: 0 }, { a: 0, b: 0 }] }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await runTick(t.db, NOW, feedOf(async (a) => (a === 'FA1' ? boom : a === 'FA2' ? final : null)))
    log.mockRestore()
    expect(await scoreRows(first)).toEqual([])
    expect((await scoreRows(second)).length).toBe(4)
  })

  it('still polls when auto-lock throws', async () => {
    const id = await season('LKA', 'LKB', min(-5), true)
    const spy = vi.spyOn(pool(), 'connect')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    spy.mockRejectedValueOnce(new Error('db blip'))
    await runTick(t.db, NOW, feedOf(async (a) => (a === 'LKA' ? final : null)))
    spy.mockRestore()
    log.mockRestore()
    expect((await scoreRows(id)).length).toBe(4)
  })

  it('auto-locks a due season', async () => {
    const id = await season('ALA', 'ALB', min(-1), true)
    await runTick(t.db, NOW, feedOf(async () => null))
    const { rows } = await pool().query(`select locked_at from seasons where id = $1`, [id])
    expect(rows[0].locked_at).not.toBeNull()
  })

  it('auto-locks 30 minutes before kickoff, not earlier (final review C3)', async () => {
    const due = await season('LDA', 'LDB', min(30), true)
    const early = await season('LEA', 'LEB', min(31), true)
    await runTick(t.db, NOW, feedOf(async () => null))
    const locked = async (id: number) => (await pool().query(`select locked_at from seasons where id = $1`, [id])).rows[0].locked_at
    expect(await locked(due)).not.toBeNull()
    expect(await locked(early)).toBeNull()
  })

  it('two simultaneous ticks leave one set of rows and no spurious audit entries', async () => {
    const id = await season('CNA', 'CNB', min(-5))
    const feed = feedOf(async (a) => (a === 'CNA' ? final : null))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => runTick(t.db, NOW, feed)))
    const logged = log.mock.calls.map((c) => String(c[1] ?? c[0]))
    log.mockRestore()
    expect(results.map((r) => r.status)).toEqual(Array(8).fill('fulfilled'))
    expect(logged).toEqual([]) // neither tick hit a duplicate-key error
    const rows = await scoreRows(id)
    expect(rows).toEqual([
      { quarter: 'FINAL', team_a: 17, team_b: 13, source: 'feed' },
      { quarter: 'Q1', team_a: 3, team_b: 0, source: 'feed' },
      { quarter: 'Q2', team_a: 10, team_b: 7, source: 'feed' },
      { quarter: 'Q3', team_a: 10, team_b: 10, source: 'feed' },
    ])
    expect(await auditN(id, 'score_corrected')).toBe(0)
  })
})
