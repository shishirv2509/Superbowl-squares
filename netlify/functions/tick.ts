import { getDatabase } from '@netlify/database'
import type { Config } from '@netlify/functions'
import type { PoolClient } from 'pg'
import { recordFeedScores } from '../lib/scores'
import { espnFeed } from '../lib/scorefeed/espn'
import type { ScoreFeed } from '../lib/scorefeed/types'
import type { Db } from '../lib/tx'
import { isGameDay } from '../lib/gameday'

// Every minute, but only on Feb 14 and 15 (UTC). Those two UTC days cover all of
// game day in US Eastern time (GAME_DAY_ET in ../lib/gameday). On every other day
// of the year the function does not run at all, so the database can sleep.
// Netlify reads this value from the source, so it must stay a plain string.
export const config: Config = { schedule: '* * 14,15 2 *' }

const POLL_LEAD_MS = 15 * 60_000
const POLL_MAX_AGE_MS = 12 * 3600_000 // stop polling a game that never reported FINAL

type SeasonRow = { id: string | number; team_a: { key: string }; team_b: { key: string } }

async function pollableSeasons(db: Db, now: Date): Promise<SeasonRow[]> {
  const client = (await db.pool.connect()) as unknown as PoolClient
  try {
    const { rows } = await client.query(
      `select id, team_a, team_b from seasons s
        where kickoff_at <= $1 and kickoff_at >= $2
          and not exists (select 1 from scores where season_id = s.id and quarter = 'FINAL')
        order by id`,
      [new Date(now.getTime() + POLL_LEAD_MS), new Date(now.getTime() - POLL_MAX_AGE_MS)])
    return rows
  } finally {
    client.release()
  }
}

/**
 * One scheduled run: pull scores for every season whose game has started (or is about to) and is not
 * finished. It never locks anything: locking is manual only (the admin presses Lock). Polling depends
 * only on the kickoff time, not on the lock; scores stored before the lock simply have no winner until
 * the lock draws the numbers.
 */
export async function runTick(db: Db, now: Date, feed: ScoreFeed): Promise<void> {
  let seasons: SeasonRow[]
  try {
    seasons = await pollableSeasons(db, now)
  } catch (err) {
    console.error('tick: could not list seasons', err)
    return
  }
  for (const s of seasons) {
    try {
      const snap = await feed.getSnapshot(s.team_a.key, s.team_b.key)
      if (snap) await recordFeedScores(db, Number(s.id), snap)
    } catch (err) {
      console.error(`tick: season ${s.id} failed`, err)
    }
  }
}

export default async function handler(): Promise<void> {
  const now = new Date()
  // The schedule also fires on the UTC hours just outside Eastern game day, and on
  // Feb 14 and 15 of later years. Stop before touching the database on those runs.
  if (!isGameDay(now)) return
  await runTick(getDatabase(), now, espnFeed())
}
