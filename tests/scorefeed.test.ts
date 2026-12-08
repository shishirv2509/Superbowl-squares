import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { espnFeed, parseScoreboard } from '../netlify/lib/scorefeed/espn'
import { manualFeed } from '../netlify/lib/scorefeed/manual'

const fixture = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}.json`, import.meta.url), 'utf8'))

describe('parseScoreboard', () => {
  it('parses an in-progress period-2 game to per-period points, A = the team whose key matches teamAKey', () => {
    const s = parseScoreboard(fixture('espn-in-progress'), 'DAL', 'SEA')
    expect(s).toEqual({ status: 'in', period: 2, periodEnded: false, periods: [{ a: 10, b: 14 }, { a: 0, b: 13 }] })
  })

  it('swaps sides when the teams are given the other way round, case-insensitively', () => {
    const s = parseScoreboard(fixture('espn-in-progress'), 'sea', 'dal')
    expect(s).toEqual({ status: 'in', period: 2, periodEnded: false, periods: [{ a: 14, b: 10 }, { a: 13, b: 0 }] })
  })

  it('parses a final game', () => {
    const s = parseScoreboard(fixture('espn-final'), 'KC', 'LAR')
    expect(s).toEqual({ status: 'final', period: 4, periodEnded: false, periods: [{ a: 0, b: 0 }, { a: 9, b: 7 }, { a: 0, b: 3 }, { a: 8, b: 0 }] })
  })

  it('keeps overtime as a fifth period', () => {
    const s = parseScoreboard(fixture('espn-overtime'), 'KC', 'LAR')!
    expect(s.status).toBe('final')
    expect(s.periods).toHaveLength(5)
    expect(s.periods[4]).toEqual({ a: 0, b: 3 })
  })

  it('parses a pre-game as status pre with no periods', () => {
    expect(parseScoreboard(fixture('espn-pregame'), 'KC', 'LAR')).toEqual({ status: 'pre', period: 0, periodEnded: false, periods: [] })
  })

  it('flags a finished period at halftime and between periods', () => {
    expect(parseScoreboard(fixture('espn-halftime'), 'DAL', 'SEA')).toEqual({
      status: 'in', period: 2, periodEnded: true, periods: [{ a: 10, b: 14 }, { a: 0, b: 13 }] })
    expect(parseScoreboard(fixture('espn-end-period'), 'DAL', 'SEA')).toMatchObject({ status: 'in', period: 1, periodEnded: true })
    expect(parseScoreboard(fixture('espn-in-progress'), 'DAL', 'SEA')!.periodEnded).toBe(false)
  })

  it('reports a final whose linescores disagree with the headline score as still in progress', () => {
    const s = parseScoreboard(fixture('espn-final-mismatch'), 'KC', 'LAR')!
    expect(s).toMatchObject({ status: 'in', period: 4, periodEnded: true })
  })

  it('returns null for statuses it does not know (postponed, delayed, cancelled)', () => {
    expect(parseScoreboard(fixture('espn-postponed'), 'KC', 'LAR')).toBeNull()
  })

  // Hand-made variants of the recorded espn-overtime fixture (NOT recorded ESPN payloads): only
  // status.type is changed, to the shapes ESPN uses for other final states.
  const withType = (type: Record<string, unknown>) => {
    const j = fixture('espn-overtime')
    j.events[0].status.type = type
    return j
  }

  it('treats STATUS_FINAL_OVERTIME (completed, state post) as final (final review I3, hand-made variant)', () => {
    const s = parseScoreboard(withType({ name: 'STATUS_FINAL_OVERTIME', state: 'post', completed: true }), 'KC', 'LAR')!
    expect(s.status).toBe('final')
    expect(s.periods).toHaveLength(5)
    expect(parseScoreboard(withType({ name: 'STATUS_SOMETHING_NEW', state: 'post' }), 'KC', 'LAR')!.status).toBe('final')
    expect(parseScoreboard(withType({ name: 'STATUS_SOMETHING_ELSE', completed: true }), 'KC', 'LAR')!.status).toBe('final')
  })

  it('still requires the linescores to add up before an unknown-name final counts (hand-made variant)', () => {
    const j = withType({ name: 'STATUS_FINAL_OVERTIME', state: 'post', completed: true })
    j.events[0].competitions[0].competitors[0].score = '999'
    expect(parseScoreboard(j, 'KC', 'LAR')).toMatchObject({ status: 'in', periodEnded: true })
  })

  it('returns null and warns once (no tokens) for an unknown status that is not completed; postponed stays null even if post', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const unknown = withType({ name: 'STATUS_UNSEEN_I3', state: 'in', completed: false })
      expect(parseScoreboard(unknown, 'KC', 'LAR')).toBeNull()
      expect(parseScoreboard(unknown, 'KC', 'LAR')).toBeNull()
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('STATUS_UNSEEN_I3'))).toHaveLength(1)
      expect(parseScoreboard(withType({ name: 'STATUS_POSTPONED', state: 'post', completed: false }), 'KC', 'LAR')).toBeNull()
    } finally {
      warn.mockRestore()
    }
  })

  it('returns null when no game has both teams', () => {
    expect(parseScoreboard(fixture('espn-final'), 'KC', 'SEA')).toBeNull()
    expect(parseScoreboard({ events: [] }, 'KC', 'LAR')).toBeNull()
    expect(parseScoreboard({}, 'KC', 'LAR')).toBeNull()
  })

  it('finds the right game among several events', () => {
    const board = { events: [...fixture('espn-in-progress').events, ...fixture('espn-final').events] }
    expect(parseScoreboard(board, 'LAR', 'KC')!.status).toBe('final')
  })
})

describe('espnFeed', () => {
  it('fetches the NFL scoreboard and parses it', async () => {
    const fetchFn = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(fixture('espn-final')), { status: 200 }))
    const s = await espnFeed(fetchFn as unknown as typeof fetch).getSnapshot('KC', 'LAR')
    expect(s!.status).toBe('final')
    expect(fetchFn.mock.calls[0][1]!.signal).toBeInstanceOf(AbortSignal)
    expect(String(fetchFn.mock.calls[0][0])).toBe('https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard')
  })

  it('throws on a non-OK response so callers can log it', async () => {
    const fetchFn = vi.fn(async () => new Response('no', { status: 503 }))
    await expect(espnFeed(fetchFn as unknown as typeof fetch).getSnapshot('KC', 'LAR')).rejects.toThrow(/503/)
  })
})

describe('manualFeed', () => {
  it('never supplies a snapshot', async () => {
    expect(await manualFeed.getSnapshot('KC', 'LAR')).toBeNull()
  })
})
