# Super Bowl Squares Implementation Plan

> **Superseded detail (owner decision, 2026-12-08):** the kickoff auto-lock described in Tasks 6 and 9 below was removed end to end (no `autolock_enabled` column, no `autoLockDue`/`runAutoLock`, the tick never locks). Locking is manual only. The mentions below are kept as the historical plan.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the invite-only, phone-first Super Bowl squares + trivia game described in the spec, hosted on Netlify.

**Architecture:** A static front end (plain HTML/CSS/ES modules, no bundler) calls one Netlify Function (`/api/*`) that is a thin router over plain service modules. Services take a database handle as their first argument, use Postgres constraints and row locks for fairness, and are tested against an in-memory Netlify Database. One Scheduled Function runs every minute to poll scores and fire the kickoff auto-lock.

**Tech Stack:** Node ≥ 20.12.2, TypeScript, Netlify Functions, `@netlify/database` (+ `@netlify/database-dev` for tests), Netlify Blobs (logos only), Vitest, plain SQL via `db.sql` / `db.pool`. No Drizzle.

**Spec:** `docs/superpowers/specs/2026-12-08-superbowl-squares-design.md`

## Global Constraints

- Hosting is Netlify; no server process or local disk. All state in Netlify Database (Postgres); migrations in `netlify/database/migrations` as `<timestamp>_<slug>/migration.sql`; never edit an applied migration.
- Use `@netlify/database` (`getDatabase`, reads `NETLIFY_DB_URL`). Never use `@netlify/neon` or `NETLIFY_DATABASE_URL`. Transactions use `db.pool`, not `db.sql`.
- Scheduled Functions: minimum 1 minute, ~30 s limit, production deploy only. Handlers must be idempotent.
- Four boards per season, keys exactly `Q1`, `Q2` (halftime), `Q3`, `FINAL` (overtime included in FINAL); each 10×10.
- Cap is "squares per player per quarter", enforced per board, server-side. Squares: UNIQUE (board, row, col).
- Player token: 128-bit random, link `/p/<token>`; admin password in env `ADMIN_PASSWORD`, session secret in `SESSION_SECRET`.
- Lock is atomic and one-time: sets `locked_at` and draws all four boards' 0–9 numbers server-side. No unlock. After lock every square/answer write is rejected server-side.
- Others' trivia answers are hidden until lock; after lock everyone sees everything.
- Trivia: 20 scored questions + one numeric tie-break (a 21st, scores no point); 1 point per correct; void allowed; over/under lines end in `.5`.
- Audit log records every result- or membership-affecting admin action with old/new values; readable by players only after lock, by display name only, never tokens or links.
- Phones poll about every 5 s. No sockets, no push, no payments, no play-by-play automation.
- Text on team colors must meet WCAG AA contrast.

## Review Focus

1. A stale phone page claims a square after the lock or after someone else took it → clear `LOCKED` / `TAKEN` error, board refreshes, nothing is written (Task 5, Task 12).
2. Two players with the same display name (`Mike` / `mike `) → rejected at add time, case- and space-insensitive (Task 4).
3. The scheduled tick runs twice at once, re-runs after a quarter is already stored, or the feed later corrects a score → no duplicate payouts, no second number draw, winners recomputed and the correction logged (Task 8).
4. A mangled, truncated or upper-cased token, or a flood of bad tokens → "not on the list" with no data leaked; flood is rate limited (Task 3).
5. Blank or partial trivia sheets, a voided question, and an over/under pushed against its line → scores computed without crashing; blank tie-break loses ties (Task 7, Task 2).

---

## File Structure

```
package.json, tsconfig.json, vitest.config.ts, netlify.toml, .gitignore
netlify/database/migrations/20261208000000_init/migration.sql
netlify/lib/
  errors.ts        GameError + code→HTTP status map
  tx.ts            withTx helper; Db type
  auth.ts          admin session cookie, player token lookup, failure rate limit
  rules/board.ts   draw, winning square, payout rollover        (pure)
  rules/trivia.ts  scoring, ranking, auto-suggest                (pure)
  rules/theme.ts   contrast + palette safety                     (pure)
  audit.ts         audit(client, entry), readAudit(db)
  seasons.ts       season setup, players, QR token reissue, payouts/paid
  squares.ts       claim / release
  lock.ts          lock(), autolock check
  trivia.ts        pool, draw, answers, results, void, leaderboard
  scores.ts        feed interface, quarter completion, winners, payouts
  scorefeed/{types,espn,manual}.ts
  teams.ts         team lookup, logo copy to Blobs
  views.ts         playerView(), adminView()
  question-pool.ts starter pool of ~40 questions
netlify/functions/api.ts   router (path /api/*)
netlify/functions/tick.ts  scheduled every minute
public/{index.html,player.html,admin.html}, public/css/theme.css
public/js/{api,theme,player,admin}.js, public/vendor/qrcode.min.js
docs/mockups/*.html        owner-review mockups
tests/**                   mirrors netlify/lib
scripts/rehearsal.ts       fake-season rehearsal
```

---

### Task 1: Scaffold, schema and test database

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `netlify.toml`, `.gitignore`, `netlify/database/migrations/20261208000000_init/migration.sql`, `netlify/lib/errors.ts`, `netlify/lib/tx.ts`, `tests/helpers/testdb.ts`, `tests/schema.test.ts`
- Note: the prototype root `index.html` stays untouched until Task 12 replaces it.

**Interfaces:**
- Produces: `type Db = ReturnType<typeof getDatabase>`; `withTx<T>(db: Db, fn: (c: PoolClient) => Promise<T>): Promise<T>` (BEGIN/COMMIT/ROLLBACK); `class GameError extends Error { code: 'LOCKED'|'TAKEN'|'CAP'|'NOT_FOUND'|'FORBIDDEN'|'INVALID'|'CONFLICT' }`; `makeTestDb(): Promise<{ db: Db; stop(): Promise<void> }>` (in-memory `NetlifyDB`, migrations applied, `getDatabase({ connectionString })`); `QUARTERS = ['Q1','Q2','Q3','FINAL'] as const`.
- Schema tables and key columns (all ids `bigint generated always as identity`):
  - `seasons(name, team_a jsonb, team_b jsonb, kickoff_at timestamptz, squares_per_player int, buy_in_cents int, payout_cents jsonb, autolock_enabled bool default true, locked_at timestamptz)` where `team_*` = `{key,name,abbr,color,color2,logoKey}` and `payout_cents` = `{Q1,Q2,Q3,FINAL,TRIVIA}`. Team A is down the side (rows), Team B across the top (columns); the admin swaps teams in setup to change this.
  - `players(season_id, name, name_key, token unique, paid bool default false)` with `UNIQUE(season_id, name_key)`.
  - `boards(season_id, quarter, row_numbers int[], col_numbers int[])` `UNIQUE(season_id, quarter)`; numbers null until lock.
  - `squares(board_id, row_idx, col_idx, player_id)` primary key `(board_id,row_idx,col_idx)`, indexes on `player_id`.
  - `question_pool(id, year, kind 'mc'|'ou'|'num', prompt, options jsonb, line numeric, auto_key text)`.
  - `season_questions(season_id, position, kind, prompt, options jsonb, line numeric, auto_key, is_tiebreak bool, voided bool, correct text)` — a snapshot, unaffected by later pool edits.
  - `answers(season_question_id, player_id, value text)` primary key `(season_question_id, player_id)`.
  - `scores(season_id, quarter, team_a int, team_b int, source 'feed'|'manual', updated_at)` primary key `(season_id, quarter)`.
  - `payout_decisions(season_id, quarter, note, at)`; `audit_log(id, season_id, at, actor, action, subject, old jsonb, new jsonb)`; `lookup_failures(ip text, at timestamptz)`.

- [ ] **Step 1: Write failing tests in `tests/schema.test.ts`**: inserting two squares with the same `(board_id,row_idx,col_idx)` throws a unique violation; inserting players `Mike` and `mike` with the same `name_key` in one season throws; a square with `row_idx = 10` throws (CHECK 0–9); `withTx` rolls back when the callback throws.
- [ ] **Step 2: Run `npx vitest run tests/schema.test.ts`** — expect FAIL (no schema / helper).
- [ ] **Step 3: Scaffold and implement.** `npm i @netlify/database @netlify/functions @netlify/blobs`; dev: `vitest typescript @netlify/database-dev @types/node @types/pg`. Write the migration with CHECK constraints (indices 0–9, `quarter in ('Q1','Q2','Q3','FINAL')`). `netlify.toml`: functions dir `netlify/functions`, publish `public`, redirects `/p/*` → `/player.html` (200), `/api/*` → function. `makeTestDb` applies migration files via `db.applyMigrations`.
- [ ] **Step 4: Run `npx vitest run`** — expect PASS. If `db.pool` is unavailable on the in-memory DB, use `getDatabase({ connectionString })` as shown in Netlify's local-dev guide.
- [ ] **Step 5: Commit** `git commit -m "feat: scaffold, schema, test db"`.

### Task 2: Pure board rules

**Files:** Create `netlify/lib/rules/board.ts`; Test `tests/rules/board.test.ts`.

**Interfaces — Produces:**
- `drawNumbers(rng?: () => number): number[]` — a uniformly shuffled permutation of 0–9 (Fisher–Yates; default `crypto.randomInt`).
- `winningSquare(scoreA: number, scoreB: number, rowNumbers: number[], colNumbers: number[]): { row: number; col: number }` — row index where `rowNumbers[row] === scoreA % 10`, column likewise for B.
- `computePayouts(input: { base: Record<Quarter, number>; winners: Record<Quarter, number | null> }): PayoutLine[]` where `PayoutLine = { quarter; playerId: number | null; amount: number; rolledIn: number; needsAdminDecision: boolean }`. An unclaimed (`null`) winner adds its amount to the next quarter in order Q1→Q2→Q3→FINAL, cascading; an unclaimed FINAL yields `playerId: null, needsAdminDecision: true`.

- [ ] **Step 1: Write failing tests:** `drawNumbers` returns 10 distinct digits and different orderings with different rngs; `winningSquare(17, 3, …)` uses digits 7 and 3; scores 0, 10, 20 map to digit 0; `computePayouts` with Q1 `null`, Q2 player 4 gives Q2 `amount = base.Q1 + base.Q2, rolledIn = base.Q1`; Q1 and Q2 both `null` cascade into Q3; FINAL `null` sets `needsAdminDecision`.
- [ ] **Step 2: Run `npx vitest run tests/rules/board.test.ts`** — FAIL.
- [ ] **Step 3: Implement the three functions as specified.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: board rules`.

### Task 3: Auth (admin session, player tokens, rate limit)

**Files:** Create `netlify/lib/auth.ts`; Test `tests/auth.test.ts`.

**Interfaces — Consumes:** `Db`, `GameError`. **Produces:**
- `newToken(): string` — 32 hex chars from `crypto.randomBytes(16)`.
- `adminLogin(password: string, env: { ADMIN_PASSWORD: string; SESSION_SECRET: string }, now?: Date): string | null` — returns a `Set-Cookie` value (`HttpOnly; Secure; SameSite=Strict; Max-Age=43200`) or `null`; compares with `timingSafeEqual`.
- `requireAdmin(cookieHeader: string | null, env, now?: Date): void` — throws `GameError('FORBIDDEN')` on missing, tampered or expired cookie.
- `playerByToken(db: Db, rawToken: string, ip: string): Promise<{ id: number; seasonId: number; name: string }>` — trims and lower-cases input; throws `GameError('NOT_FOUND')` ("not on the list") on no match; records a row in `lookup_failures` per miss and throws `FORBIDDEN` after more than 20 misses from one ip in 10 minutes.

- [ ] **Step 1: Write failing tests:** correct password returns a cookie that `requireAdmin` accepts; wrong password returns `null`; a cookie with one flipped character, and one older than 12 h, both throw `FORBIDDEN`; `playerByToken` accepts ` ABC… ` (upper-case, padded) for an existing token; a truncated token and an empty string throw `NOT_FOUND` and leak no player data in the message; the 21st miss from one ip throws `FORBIDDEN` while a different ip still gets `NOT_FOUND`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** HMAC-SHA256 signed cookie `payload.sig` with an expiry timestamp; token lookup is a single indexed query.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: auth and token lookup`.

### Task 4: Seasons, players, audit log

**Files:** Create `netlify/lib/audit.ts`, `netlify/lib/seasons.ts`; Test `tests/seasons.test.ts`.

**Interfaces — Produces:**
- `audit(c: PoolClient, e: { seasonId: number; actor: 'admin'|'system'; action: string; subject?: string; old?: unknown; new?: unknown }): Promise<void>`.
- `createSeason(db, input: SeasonInput): Promise<{ id: number; warnings: string[] }>` creates the season plus its four boards; `warnings` includes the cap/board-fill warning when players × cap ≠ 100 (computed again whenever players change). `updateSeason(db, id, patch)` rejects with `LOCKED` after lock.
- `addPlayer(db, seasonId, name: string): Promise<{ id; token }>`, `removePlayer(db, seasonId, playerId)` (before lock only; deletes their squares and answers), `reissueToken(db, seasonId, playerId): Promise<{ token }>`, `setPaid(db, seasonId, playerId, paid: boolean)`.
- `copySeason(db, fromSeasonId, name): Promise<{ id }>` copies settings and player names with fresh tokens.

Rules: names are trimmed, 1–20 chars, unique by `name_key = lower(trim(name))`; the audit entry for `reissueToken` stores the string `"reissued"`, never a token value.

- [ ] **Step 1: Write failing tests:** `createSeason` makes exactly four boards; 20 players with cap 5 yields no warning, 19 players yields a warning mentioning 95 squares; `addPlayer('Mike')` then `addPlayer(' mike ')` throws `CONFLICT`; `reissueToken` makes the old token fail `playerByToken` and the new one pass, and no audit row contains either token string; `removePlayer` after lock throws `LOCKED`; `removePlayer` before lock deletes that player's squares; every mutating call writes one audit row.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** with `withTx`; each mutation takes `SELECT … FROM seasons WHERE id=$1 FOR UPDATE` first so it serializes against the lock.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: seasons, players, audit`.

### Task 5: Square claim and release (fairness core)

**Files:** Create `netlify/lib/squares.ts`; Test `tests/squares.test.ts`.

**Interfaces — Produces:** `claimSquare(db, playerId: number, quarter: Quarter, row: number, col: number): Promise<void>` and `releaseSquare(db, playerId, quarter, row, col): Promise<void>`. Inside one transaction: `SELECT … FROM seasons FOR SHARE` (so the lock's `FOR UPDATE` and claims never interleave) → `LOCKED` if `locked_at` set; `SELECT … FROM players WHERE id=$1 FOR UPDATE` then count that player's squares on that board → `CAP` at `squares_per_player`; insert → unique violation maps to `TAKEN`; invalid row/col → `INVALID`. `releaseSquare` only deletes the caller's own square, `LOCKED` after lock.

- [ ] **Step 1: Write failing tests:** 30 parallel `claimSquare` calls from 30 different players on the same cell leave exactly one row and exactly 29 `TAKEN` errors; one player firing 10 parallel claims on different cells with cap 5 ends with exactly 5 squares and 5 `CAP` errors; the cap is per board (5 on Q1 does not block Q2); `claimSquare` after `locked_at` is set throws `LOCKED` and writes nothing; releasing another player's square throws `FORBIDDEN`; a released square can be claimed by someone else; claim with row 10 throws `INVALID`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement as specified** (Review Focus 1 is this task's locked/taken tests).
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: atomic square claims`.

### Task 6: Lock, number draw, kickoff auto-lock

**Files:** Create `netlify/lib/lock.ts`; Test `tests/lock.test.ts`.

**Interfaces — Produces:** `emptySquares(db, seasonId): Promise<Record<Quarter, number>>` (for the admin warning); `lockGame(db, seasonId, actor: 'admin'|'system'): Promise<{ lockedAt: Date; alreadyLocked: boolean }>` — one transaction: `FOR UPDATE` on the season row; if already locked return `alreadyLocked: true` without touching boards; otherwise set `locked_at = now()` and write independent `drawNumbers()` for each board's rows and columns, and an audit row. Never refuses for empty squares. `autoLockDue(db, now: Date): Promise<number[]>` returns season ids with `autolock_enabled`, `kickoff_at <= now` and not locked; `runAutoLock(db, now): Promise<void>` calls `lockGame(…, 'system')` for each.

- [ ] **Step 1: Write failing tests:** after `lockGame` all four boards have 10 distinct digits per axis and the four boards' arrays are not all identical; a second `lockGame` returns `alreadyLocked: true` and leaves the numbers unchanged; two concurrent `lockGame` calls yield one draw; lock with 60 empty squares succeeds; `runAutoLock` ignores seasons with `autolock_enabled=false` and future kickoffs, and is a no-op on an already-locked season; editing `kickoff_at` is picked up on the next call.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement as specified.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: lock and auto-lock`.

### Task 7: Trivia (rules, pool, answers, results)

**Files:** Create `netlify/lib/rules/trivia.ts`, `netlify/lib/question-pool.ts`, `netlify/lib/trivia.ts`; Test `tests/rules/trivia.test.ts`, `tests/trivia.test.ts`.

**Interfaces — Produces (pure, `rules/trivia.ts`):**
- `scoreAnswer(q: { kind; voided: boolean; correct: string | null }, value: string | null): 0 | 1` — voided, unanswered or unresolved → 0.
- `rankPlayers(players: { id: number; points: number; tiebreak: number | null }[], actualTiebreak: number | null): { id: number; points: number; rank: number; winner: boolean }[]` — most points first; ties broken by absolute distance to `actualTiebreak`, a `null` tie-break loses to any number; still-tied players share the win (all marked `winner`).
- `suggestAnswer(q: { auto_key: 'WINNER'|'HALFTIME_LEADER'|'TOTAL_OU'|'MARGIN_BAND'; line?: number; options?: {key; min; max}[] }, scores: Partial<Record<Quarter, {a: number; b: number}>>): string | null` — `WINNER` → `'A'|'B'` from FINAL; `HALFTIME_LEADER` from Q2; `TOTAL_OU` → `'over'|'under'` from FINAL total vs `line`; `MARGIN_BAND` → the option whose range contains |a−b|; `null` when data is missing or tied.
- Pool: `STARTER_POOL: PoolQuestion[]` of ~40 questions; every over/under line ends in `.5`.

**Produces (service, `trivia.ts`):** `seedPool(db, year)`, `drawQuestions(db, seasonId): Promise<void>` (20 random scored + 1 tie-break; redraw allowed before lock), `swapQuestion(db, seasonId, position, poolQuestionId | custom: PoolQuestion)`, `saveAnswer(db, playerId, seasonQuestionId, value: string): Promise<void>` (`LOCKED` after lock; validates value against the kind), `setCorrect(db, seasonId, seasonQuestionId, correct: string)`, `voidQuestion(db, seasonId, seasonQuestionId)`, `leaderboard(db, seasonId)` using the pure ranking. Admin calls write audit rows.

- [ ] **Step 1: Write failing tests:** `scoreAnswer` gives 0 for a voided question and for `null`; `rankPlayers` — 12 vs 11 points ranks by points; 12 vs 12 with tie-break 100 vs 104 and actual 103 → the 104 player wins; a player with no tie-break answer loses a tie; equal distance shares the win; `suggestAnswer('TOTAL_OU', line 47.5)` with FINAL 27–21 returns `'over'`, with 20–21 returns `'under'`, with no FINAL returns `null`; every `STARTER_POOL` over/under `line % 1 === 0.5`; `drawQuestions` produces 21 rows with exactly one tie-break; a blank sheet and a partial sheet both score without throwing; `saveAnswer` after lock throws `LOCKED`; `saveAnswer('maybe')` on an over/under throws `INVALID`.
- [ ] **Step 2: Run** `npx vitest run tests/rules/trivia.test.ts tests/trivia.test.ts` — FAIL.
- [ ] **Step 3: Implement.** Write the pool from current research (search the web for this year's popular Super Bowl prop questions at build time), covering coin toss, first score, total points, halftime-leader, margin, anthem length, halftime show, MVP position, plus a mix of auto-suggestable and manual questions.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: trivia`.

### Task 8: Score feed, quarter completion, winners and payouts

**Files:** Create `netlify/lib/scorefeed/{types,espn,manual}.ts`, `netlify/lib/scores.ts`, `tests/fixtures/espn-*.json`; Test `tests/scorefeed.test.ts`, `tests/scores.test.ts`.

**Interfaces — Produces:**
- `type FeedSnapshot = { status: 'pre'|'in'|'final'; period: number; periods: { a: number; b: number }[] }` (per-period points; cumulative computed by the service).
- `interface ScoreFeed { getSnapshot(teamAKey: string, teamBKey: string): Promise<FeedSnapshot | null> }`; `espnFeed(fetchFn = fetch): ScoreFeed` parses ESPN's scoreboard JSON `linescores`.
- `recordFeedScores(db, seasonId, snap: FeedSnapshot): Promise<{ changedQuarters: Quarter[] }>` — stores cumulative score for each completed period (period 2 complete → `Q2`; `final` → `FINAL`, overtime included); upserts, and if an already-stored value changes, records an audit row `score_corrected`.
- `setManualScore(db, seasonId, quarter, a, b)` (audit row, `source = 'manual'`; a manual value is never overwritten by the feed).
- `quarterResults(db, seasonId): Promise<QuarterResult[]>` where `QuarterResult = { quarter; complete: boolean; winnerPlayerId: number | null; winnerName: string | null; amount: number; rolledIn: number; unpaidWinner: boolean; needsAdminDecision: boolean }`, built with `winningSquare` and `computePayouts`; `recordDecision(db, seasonId, quarter, note)`.

- [ ] **Step 1: Write failing tests.** Feed: the recorded ESPN fixture parses to per-period points; a fixture mid-game 3rd period yields only `Q1`,`Q2` as complete; a fixture with overtime puts the overtime points into `FINAL`. Service: `recordFeedScores` twice with the same snapshot changes nothing and writes no audit rows; a later snapshot that corrects Q2 from 10–7 to 10–10 updates the score, changes the winning square and writes one `score_corrected` row; a manual Q2 score is not overwritten by the feed; `quarterResults` flags `unpaidWinner` when the winner's `paid` is false and never changes the amount; scores of 0–0 pick the digit-0 square; with no claimed square at the winning cell the amount rolls into the next quarter.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Verify ESPN's real response shape against a live regular-season game and save sanitized fixtures; keep manual entry as the fallback.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Create `netlify/functions/tick.ts`** (`config.schedule = '* * * * *'`): `runAutoLock(db, new Date())`, then for each unlocked-or-locked, not-finished season fetch the snapshot and `recordFeedScores`; catch and log feed errors without throwing. Test with `tests/tick.test.ts`: two simultaneous `tick` runs on the same fixture leave identical rows and a single set of audit entries.
- [ ] **Step 6: Commit** `feat: score feed and payouts`.

### Task 9: Teams, logos and theme rules

**Files:** Create `netlify/lib/rules/theme.ts`, `netlify/lib/teams.ts`; Test `tests/rules/theme.test.ts`, `tests/teams.test.ts`.

**Interfaces — Produces:**
- `contrastRatio(hexA, hexB): number`; `readableText(bg: string): '#ffffff' | '#111111'` (whichever meets AA ≥ 4.5; best of the two otherwise); `safeTheme(a: TeamColors, b: TeamColors): { a: TeamTheme; b: TeamTheme }` where it darkens/lightens a color that fails AA against its text and swaps team B's accent for a neutral accent when `deltaE(a.color, b.color) < 20`.
- `listNflTeams(fetchFn = fetch): Promise<TeamInfo[]>` from ESPN's teams endpoint (`key, name, abbr, color, color2, logoUrl`); `storeLogo(blobs, key, url): Promise<string>` copies the image into a Blobs store and returns `logoKey`; `getLogo(blobs, logoKey): Promise<{ bytes; contentType } | null>`.

- [ ] **Step 1: Write failing tests:** white on `#FFFFFF` ratio 1, black on white 21; `readableText('#FFC20E')` returns `#111111` and `readableText('#00338D')` returns `#ffffff`; two near-identical blues trigger the neutral accent while red vs blue does not; `listNflTeams` against a recorded fixture returns 32 teams with a `#`-prefixed color; `storeLogo` + `getLogo` round-trips bytes using an in-memory blobs stub; a missing logo returns `null` (UI shows the initials badge).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Verify ESPN's teams response shape live and record the fixture.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: team data and theme rules`.

### Task 10: Views and API router

**Files:** Create `netlify/lib/views.ts`, `netlify/functions/api.ts`; Test `tests/views.test.ts`, `tests/api.test.ts`.

**Interfaces — Produces:**
- `playerView(db, playerId): Promise<PlayerView>`: season (teams with `safeTheme`), `locked`, `lockedAt`, four boards (`squares: { row; col; playerName }[]`, `rowNumbers`/`colNumbers` only when locked), `mine`, trivia questions with `myAnswer` (everyone's answers only when locked), `leaderboard`, `quarterResults`, `payouts` totals, `audit` (only when locked; names only).
- `adminView(db, seasonId)`: everything above plus tokens/links, `paid`, `emptySquares`, warnings, `payout_decisions`, unresolved questions, flagged `unpaidWinner` / `needsAdminDecision`.
- Router in `api.ts` with `route(method, pattern, handler)`: maps `GameError.code` → HTTP (`LOCKED` 423, `TAKEN`/`CAP`/`CONFLICT` 409, `INVALID` 400, `NOT_FOUND` 404, `FORBIDDEN` 403); player routes read the token from header `x-player-token`; admin routes call `requireAdmin`; write routes require `content-type: application/json`. Routes: `POST /api/admin/login`, `GET/POST` season, players, lock, questions, results, scores, paid, decisions; `GET /api/player/view`, `POST /api/player/claim|release|answer`; `GET /api/logo/:key`.

- [ ] **Step 1: Write failing tests:** before lock `playerView` for player A contains no other player's answers and `rowNumbers: null`; after lock it contains everyone's answers, numbers and the audit log, and no string in the whole payload matches any player token; `adminView` is rejected without the admin cookie (`FORBIDDEN`); `POST /api/player/claim` with a bad token returns 404; a claim after lock returns 423 with `{ error: 'LOCKED' }`; a write with `content-type: text/plain` returns 400.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** views and router; services stay unchanged.
- [ ] **Step 4: Run `npx vitest run`** — all PASS.
- [ ] **Step 5: Commit** `feat: views and api`.

### Task 11: Mockups (owner review gate)

**Files:** Create `docs/mockups/player.html`, `docs/mockups/trivia.html`, `docs/mockups/admin.html` (static, fake data, real team colors for one sample matchup).

- [ ] **Step 1: Build static mobile-first mockups** per spec §15a: sticky header with both logos and live score, tabs (Squares / Trivia / Winners), Q1–FINAL switcher, 10×10 board with open / mine / others / winner states, "🔒 Game locked" banner state, trivia sheet in answered / unanswered / locked states, and the admin checklist.
- [ ] **Step 2: Screenshot with Playwright** at 390×844 into `docs/mockups/*.png`.
- [ ] **Step 3: Commit** `docs: mockups`, then **stop and send the mockups to the owner. Do not start Tasks 12–13 until they approve or request changes.**

### Task 12: Player UI

**Files:** Create `public/player.html`, `public/css/theme.css`, `public/js/{api,theme,player}.js`; replace root `index.html` with a plain "scan your QR code to join" landing page at `public/index.html` and delete the old root file; Test `tests/e2e/player.spec.ts` (Playwright, mobile viewport).

**Interfaces — Consumes:** `GET /api/player/view`, `POST /api/player/claim|release|answer`. **Produces:** `api.js` exports `request(path, opts)`; `theme.js` exports `applyTheme(view.season)` setting CSS variables `--a`, `--a-text`, `--b`, `--b-text`; `player.js` polls `playerView` every 5 s, stores the token in `localStorage` on first load of `/p/<token>`.

- [ ] **Step 1: Write failing e2e tests** (against a seeded local `netlify dev`): opening `/p/<valid>` shows the player's name, both team logos, and the Q1 board; tapping an open square shows a confirm, then the square turns "mine"; a square claimed by another player in the meantime shows "taken" and the board refreshes (Review Focus 1); after the admin locks, the page shows the "Game locked" banner with the time, disables tapping, shows numbers and everyone's trivia answers; `/p/garbage` shows "not on the list"; contrast of header text meets AA for the seeded teams.
- [ ] **Step 2: Run `npx playwright test tests/e2e/player.spec.ts`** — FAIL.
- [ ] **Step 3: Implement the UI to match the approved mockups.** Tap targets ≥ 44 px; squares show first names/initials; no frameworks or build step.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: player ui`.

### Task 13: Admin UI

**Files:** Create `public/admin.html`, `public/js/admin.js`, `public/vendor/qrcode.min.js` (vendored single-file QR generator); Test `tests/e2e/admin.spec.ts`.

**Interfaces — Consumes:** all `/api/admin/*` routes. The page is a five-step checklist: Setup (teams from `listNflTeams` with color/logo override, kickoff, cap with live warning, money) → Players & QR (add by name, QR + copyable link, re-issue, paid toggle) → Questions (draw 20, swap, add custom, tie-break) → Lock (empty-square warning, confirm, auto-lock toggle) → Results (enter correct answers with suggested answers pre-filled, void, enter/correct scores, flagged unpaid winners and unresolved payouts with a decision note, audit log).

- [ ] **Step 1: Write failing e2e tests:** login with wrong password shows an error, correct one opens the checklist; adding `Mike` then `mike` shows the duplicate-name error; adding a player shows a QR whose encoded URL equals the displayed link; the cap warning appears when 19 players are listed; locking shows the empty-square confirmation; a suggested answer is pre-filled but not saved until confirmed; a flagged unpaid winner shows a decision field.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** to match the approved mockups.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: admin ui`.

### Task 14: Rehearsal and deployment

**Files:** Create `scripts/rehearsal.ts`, `README.md` (replace stub), `docs/runbook.md`.

- [ ] **Step 1: Write `scripts/rehearsal.ts`** — seeds a fake season (4 test players, cap 3), claims squares, answers trivia, locks, replays a recorded feed fixture quarter by quarter through `recordFeedScores`, and prints each quarter's winner, the trivia ranking and flagged payouts. Add `tests/rehearsal.test.ts` asserting the script's expected winners for the fixture.
- [ ] **Step 2: Run `npx vitest run tests/rehearsal.test.ts`** — PASS.
- [ ] **Step 3: Write `docs/runbook.md`**: env vars (`ADMIN_PASSWORD`, `SESSION_SECRET`), `netlify database init`/deploy steps (production deploy first creates the database; if first deploy returns 401, deploy a preview first), game-day checklist (lock time, check the feed on a regular-season game two weeks ahead, manual score fallback, yearly "copy last season").
- [ ] **Step 4: Deploy to a Netlify preview and verify** `GET /api/player/view` with a valid token returns the season, the scheduled function appears in the Netlify dashboard (production deploys only), and one end-to-end pass of the rehearsal works against the deployed site.
- [ ] **Step 5: Commit** `docs: runbook and rehearsal`.

---

## Self-review notes

- **Spec coverage:** roles/auth §7 → Task 3; season setup §8 → Task 4 (+13); boards/claims §9 → Task 5; lock §10 → Task 6; trivia §11 → Task 7; winners/feed §12 → Task 8; money §13 → Tasks 4, 8, 13; fairness §14 → Tasks 3–6, 10; visual §15a → Tasks 9, 11–13; testing §16 → every task + Task 14.
- **Left to the builder (per spec §17):** exact column types beyond those named, endpoint payload shapes, polling interval (~5 s), QR library choice, wording of the 40-question pool.
