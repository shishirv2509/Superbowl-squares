import type { FeedSnapshot, ScoreFeed } from './types'

const SCOREBOARD_URL = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard'

type Competitor = { score?: string; linescores?: { value?: number }[]; team?: { abbreviation?: string } }
type Event = {
  status?: { period?: number; type?: { name?: string } }
  competitions?: { competitors?: Competitor[] }[]
}

const abbr = (c: Competitor) => c.team?.abbreviation?.toUpperCase()

// Anything else (postponed, delayed, cancelled, ...) is unknown: record nothing.
const STATUS: Record<string, FeedSnapshot['status']> = {
  STATUS_SCHEDULED: 'pre',
  STATUS_IN_PROGRESS: 'in',
  STATUS_END_PERIOD: 'in',
  STATUS_HALFTIME: 'in',
  STATUS_FINAL: 'final',
}
const PAUSED = new Set(['STATUS_END_PERIOD', 'STATUS_HALFTIME'])

/** Finds the game between the two teams (either order) in an ESPN scoreboard payload. */
export function parseScoreboard(json: unknown, teamAKey: string, teamBKey: string): FeedSnapshot | null {
  const a = teamAKey.toUpperCase()
  const b = teamBKey.toUpperCase()
  const events = ((json as { events?: Event[] } | null)?.events ?? []) as Event[]
  for (const e of events) {
    const comps = e.competitions?.[0]?.competitors ?? []
    const ca = comps.find((c) => abbr(c) === a)
    const cb = comps.find((c) => abbr(c) === b)
    if (!ca || !cb) continue
    const name = e.status?.type?.name ?? ''
    let status = STATUS[name]
    if (!status) return null
    const la = ca.linescores ?? []
    const lb = cb.linescores ?? []
    const n = Math.max(la.length, lb.length)
    const periods = Array.from({ length: n }, (_, i) => ({ a: la[i]?.value ?? 0, b: lb[i]?.value ?? 0 }))
    let periodEnded = PAUSED.has(name)
    if (status === 'final') {
      // The headline score is authoritative; do not call the game final until the linescores add up to it.
      const sum = (xs: { value?: number }[]) => xs.reduce((t, x) => t + (x.value ?? 0), 0)
      if (sum(la) !== Number(ca.score) || sum(lb) !== Number(cb.score)) {
        status = 'in'
        periodEnded = true
      }
    }
    return { status, period: e.status?.period ?? 0, periodEnded, periods }
  }
  return null
}

export function espnFeed(fetchFn: typeof fetch = fetch): ScoreFeed {
  return {
    async getSnapshot(teamAKey, teamBKey) {
      const res = await fetchFn(SCOREBOARD_URL, { signal: AbortSignal.timeout(10_000) })
      if (!res.ok) throw new Error(`ESPN scoreboard responded ${res.status}`)
      return parseScoreboard(await res.json(), teamAKey, teamBKey)
    },
  }
}
