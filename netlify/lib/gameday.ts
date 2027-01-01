// When the score tick is allowed to run.
//
// The tick reads the database every time it runs, and a Netlify Database only
// sleeps after a few idle minutes. Running it every minute all year kept the
// database awake around the clock and used most of the team's Netlify credits.
// So the tick now runs on game day only, judged in US Eastern time.
//
// To poll on another day: use the admin "poll once" route
// (POST /api/admin/seasons/:id/poll), which does not depend on this file, or
// change GAME_DAY_ET and the tick's schedule together (tests/tick.test.ts
// checks that they agree).
//
// This file has no imports on purpose, so the tick can decide to stop before
// it loads or touches the database.

/** Super Bowl LXI, Sunday, February 14, 2027 (US Eastern date). */
export const GAME_DAY_ET = '2027-02-14'

const EASTERN = 'America/New_York'

/** The calendar date of `now` in US Eastern time, as YYYY-MM-DD. */
export function easternDate(now: Date): string {
  // en-CA formats dates as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: EASTERN, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now)
}

/** True only while it is game day in US Eastern time. */
export function isGameDay(now: Date, gameDay: string = GAME_DAY_ET): boolean {
  return easternDate(now) === gameDay
}
