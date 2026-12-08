import type { FeedSnapshot, ScoreFeed } from './types'

const SCOREBOARD_URL = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard'

type Competitor = { score?: string; linescores?: { value?: number }[]; team?: { abbreviation?: string } }
type Event = {
  status?: { period?: number; type?: { name?: string; completed?: boolean } }
  competitions?: { competitors?: Competitor[] }[]
}

const abbr = (c: Competitor) => c.team?.abbreviation?.toUpperCase()

function statusOf(e: Event): FeedSnapshot['status'] {
  const t = e.status?.type
  if (t?.completed || t?.name === 'STATUS_FINAL') return 'final'
  if (t?.name === 'STATUS_SCHEDULED') return 'pre'
  return 'in'
}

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
    const la = ca.linescores ?? []
    const lb = cb.linescores ?? []
    const n = Math.max(la.length, lb.length)
    const periods = Array.from({ length: n }, (_, i) => ({ a: la[i]?.value ?? 0, b: lb[i]?.value ?? 0 }))
    return { status: statusOf(e), period: e.status?.period ?? 0, periods }
  }
  return null
}

export function espnFeed(fetchFn: typeof fetch = fetch): ScoreFeed {
  return {
    async getSnapshot(teamAKey, teamBKey) {
      const res = await fetchFn(SCOREBOARD_URL)
      if (!res.ok) throw new Error(`ESPN scoreboard responded ${res.status}`)
      return parseScoreboard(await res.json(), teamAKey, teamBKey)
    },
  }
}
