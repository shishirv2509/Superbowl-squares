# Super Bowl Squares

A private, hosted Super Bowl squares game for a group of friends. Players join from their own phones with a personal link, pick squares on four 100-square boards (Q1, Q2, Q3, Final) and answer a 20-question trivia sheet. One admin controls who can play, locks the game and settles the money. The app only *tracks* money (who has paid, who won what); it never moves any.

Design spec: [docs/superpowers/specs/2026-12-08-superbowl-squares-design.md](docs/superpowers/specs/2026-12-08-superbowl-squares-design.md)
Operations and deployment: [docs/runbook.md](docs/runbook.md)

## Features

- Admin-only player list; each player gets a private link (`/p/<token>`), no passwords and no sign-up.
- Four boards (Q1, Q2, Q3, Final), first come first served, with a per-player square cap.
- Lock (manual only: the admin presses Lock, before the anthem and coin toss; there is no auto-lock) draws every board's row and column numbers at random, once, and freezes squares and trivia answers.
- Winners computed from the quarter and final scores. Scores come from ESPN's scoreboard feed, with a manual entry fallback.
- Unclaimed Q1-Q3 prizes roll into the next quarter; an unclaimed Final is flagged for the admin to decide.
- 20 scored trivia questions plus a numeric tie-break, drawn from a starter pool the admin can swap or void.
- Payout tracking: buy-in, paid flags, per-quarter amounts, trivia prize, audit log.
- Team colours, logos (stored in Netlify Blobs) and readable themes.
- "Copy last season" to carry the player list into a new year (fresh tokens).

## How it works

Admin (`/admin`, password login): create the season (teams, kickoff, squares per player, buy-in, payouts), add players and share their links, load and draw trivia, mark players paid, lock the game before the anthem and coin toss (nothing locks it automatically), watch scores arrive, enter the trivia answers, and record decisions for flagged payouts.

Players (`/p/<token>`): see the boards and claim or release squares until the lock, answer trivia until the lock, then follow live results, the trivia leaderboard and payouts.

## Architecture

- Static HTML/CSS/JS in `public/` (no build step), routed by `netlify.toml`: `/p/*` serves the player page, `/admin` the admin page. The API function claims `/api/*` itself through its `config.path` (no redirect rule). `netlify.toml` also sets security headers (Content-Security-Policy, nosniff, no referrer) for every path.
- `netlify/functions/api.ts`: the JSON API (admin cookie session; player token in the `x-player-token` header).
- `netlify/functions/tick.ts`: a scheduled function that polls ESPN for seasons whose game is about to start or in progress. It runs every minute on game day only (`GAME_DAY_ET` in `netlify/lib/gameday.ts`, US Eastern time) and does nothing on any other day, so the database can sleep. It never locks a season.
- `netlify/lib/`: the services (seasons, squares, lock, trivia, scores, views, auth) and pure rules in `netlify/lib/rules/`.
- Netlify Database (Postgres) for all game state; schema in `netlify/database/migrations/`, applied by Netlify on deploy.
- Netlify Blobs (`logos` store) for team logos.

## Local development and tests

```bash
npm install
npm test            # vitest run, using an in-memory Postgres (@netlify/database-dev)
npm run test:pg     # same tests against a real Postgres (TEST_DATABASE_URL, default postgres://postgres@localhost:54329/t)
npm run test:e2e    # Playwright browser tests (tests/e2e) against a local harness server
npm run typecheck   # tsc --noEmit
npm run rehearsal   # replay a recorded game end to end with pinned numbers (deterministic); `-- overtime` for the overtime fixture, `-- --random` for a real random draw
```

`test:pg` is where the real row-lock and concurrency behaviour is exercised; the in-memory database serialises connections. The rehearsal (`scripts/rehearsal.ts`) seeds four players, claims squares, answers trivia, locks, replays a recorded ESPN fixture quarter by quarter through the real tick, and prints each winner, the trivia ranking and everything flagged for the admin.

## Configuration

| Variable | Required | Purpose |
|---|---|---|
| `ADMIN_PASSWORD` | yes | The admin login password; at least 12 characters. |
| `SESSION_SECRET` | yes | Signs the admin session cookie; at least 16 characters. If either variable is missing or too short, admin login is refused. |

Database connection and Blobs are configured automatically by Netlify. Set the variables in the Netlify dashboard or with `netlify env:set` (see the runbook).

## Fairness guarantees

- A square can never be double-claimed (unique constraint plus row locks); the per-player cap is enforced under a lock.
- Numbers are drawn once, at lock, with a cryptographic RNG, after all squares and answers are final. Nobody, including the admin, can see or change them beforehand.
- After the lock no square or answer can change; the API rejects it.
- Trivia answers stay hidden from other players until the lock, and players do not see the correct answers before the lock either.
- Every admin action and every score correction is written to an audit log visible to the admin.
- Player tokens are unguessable (128-bit), failed lookups are rate-limited (valid links always work), and admin login attempts are rate-limited.
- A manual score always beats the feed; the feed can never overwrite one.

## Known limits

ESPN's scoreboard is an unofficial feed and may change or fail; the manual score entry is the fallback. See the runbook.

- Team logos can only be copied from ESPN's team list; there is no logo upload in v1. A team without a logo shows a monogram badge.
- The admin can see every player's token and link (needed to share and reissue them). This is an accepted fairness assumption (spec §7): the admin is trusted not to play as someone else.
- Team names are baked into the drawn trivia questions, so the teams cannot change once questions are drawn (colors can).
