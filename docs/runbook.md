# Runbook

## Environment variables

Set both on the Netlify site (Site configuration > Environment variables, or the CLI) before relying on the admin page.

| Variable | Rule |
|---|---|
| `ADMIN_PASSWORD` | At least 12 characters. This is the single admin password. |
| `SESSION_SECRET` | At least 16 characters, random. Signs the 12-hour admin session cookie. |

If either is missing, `ADMIN_PASSWORD` is shorter than 12 characters, or `SESSION_SECRET` is shorter than 16 characters, admin login fails (the code treats the environment as unusable). Changing `SESSION_SECRET` logs the admin out. The database connection and Blobs need no variables.

Generate values (do not commit them):

```bash
openssl rand -base64 32     # use as SESSION_SECRET
```

## First deploy (owner runs this)

> Not yet verified end to end: the `netlify database init/status` commands, the 401-on-first-deploy advice and the dashboard wording in this runbook come from Netlify's documentation and the project brief. No deploy was run while writing it. Confirm them on the first real deploy and correct this file where reality differs.

Prerequisites: Node 20.12.2 or newer, a Netlify account on a plan that includes Netlify Database (credit-based plans), and the Netlify CLI 26.0.0 or newer.

```bash
cd Superbowl-squares
npm install
npm install -g netlify-cli          # skip if already installed
netlify login
netlify link                         # link to an existing site, or: netlify init   (creates a new site)

# Required secrets (replace the placeholders; never commit them)
netlify env:set ADMIN_PASSWORD '<choose-a-password>'
netlify env:set SESSION_SECRET "$(openssl rand -base64 32)"

# Confirms @netlify/database is installed and the migration in netlify/database/migrations is found.
# (The database itself is created by the first deploy; the migration is applied before publish.)
netlify database init --yes
netlify database status

# Production deploy. The first one creates the site's database and applies the migrations.
netlify deploy --build --prod
```

If the first production deploy fails with `401 Access Denied` while creating the database, deploy a preview first, then repeat the production deploy:

```bash
netlify deploy --build            # preview (no --prod)
netlify deploy --build --prod
```

If a preview also fails, stop and report the exact error and deploy log URL to Netlify support; do not work around it with raw API calls.

On the FIRST deploy (the preview, if you made one, otherwise the first production deploy) run the `/api/player/view` curl smoke test from Post-deploy verification step 2 against that deploy's URL straight away. The API is routed only by the function's own `config.path: '/api/*'` (there is deliberately no `/api/*` redirect in `netlify.toml`); a 404 HTML page instead of the JSON `{"error":"NOT_FOUND",...}` means routing is wrong.

Notes:
- The scheduled function (`tick`, every minute on game day only) runs on production deploys only. A preview deploy will not poll scores. (Nothing ever locks a game automatically; see Game-day checklist.)
- A deploy preview gets its own database branch forked from production data, and preview URLs are public. Do not use a preview for a real game.
- Never edit, rename or delete an applied migration; add a new one instead.
- Env vars set after a deploy only apply to the next deploy: redeploy after changing them.

## Post-deploy verification (owner runs this)

Replace `$SITE` with the production URL (for example `https://your-site.netlify.app`).

1. Static pages and routing
   ```bash
   curl -sI "$SITE/" | head -1                       # HTTP/2 200
   curl -sI "$SITE/admin" | head -1                  # HTTP/2 200 (served from admin.html)
   curl -sI "$SITE/p/anything" | head -1             # HTTP/2 200 (player.html)
   ```
2. API reachable and admin protected
   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' "$SITE/api/admin/seasons"                     # 403 (no session)
   curl -s -o /dev/null -w '%{http_code}\n' -H 'x-player-token: nope' "$SITE/api/player/view"   # 404 (Not on the list)
   curl -s -c /tmp/sq.jar -H 'content-type: application/json' -d '{"password":"<ADMIN_PASSWORD>"}' "$SITE/api/admin/login"   # {"ok":true}
   curl -s -b /tmp/sq.jar "$SITE/api/admin/seasons"                                       # [] on a fresh database
   ```
   A 500 here, or an error mentioning the database, means the migration or env vars did not apply: check the deploy log. The `x-player-token: nope` call must return JSON (`{"error":"NOT_FOUND","message":"Not on the list"}`); an HTML 404 page means the `/api/*` route is not reaching the function.
   Security headers: `curl -sI "$SITE/" | grep -i -E 'content-security-policy|x-content-type-options|referrer-policy'` shows all three.
3. Valid player token (after creating a season and a player in `/admin`)
   ```bash
   curl -s -H 'x-player-token: <token from the player link>' "$SITE/api/player/view"      # JSON containing the season
   ```
4. Netlify dashboard
   - Deploys: the production deploy is "Published" and the log shows the migration `20261208000000_init` applied.
   - Logs and metrics > Functions: `api` and `tick` are both listed. Under `tick`, a "Scheduled" badge. It runs only on Feb 14 and 15 (UTC), so outside game day you will see no invocations; that is expected. Open its log; each run should finish without errors (a quiet run logs nothing).
   - Database: the site shows a Netlify Database with the tables from the migration.
   - Blobs: a `logos` store appears after the first logo upload.
5. One end-to-end pass: in `/admin` create a throwaway season named `TEST lock`, add a player, open the player link on a phone, claim a square, then press Lock in `/admin` (the board numbers appear on the phone within a few seconds). Then delete nothing: just do not reuse that season for the real game, or create the real season fresh.

   Rule for every rehearsal or throwaway season in production: name it starting with `TEST` and set its kickoff far in the future, so the minute tick does not poll ESPN for it. (Nothing locks a season automatically.)
6. Optionally run the local rehearsal (`npm run rehearsal`; it uses pinned numbers and claims, so the output is identical every run, and `npm run rehearsal -- --random` uses the real random draw instead). Expected output:
   ```
   Quarter results
     Q1    KC 0 - LAR 0     Ann wins $100.00
     Q2    KC 9 - LAR 7     no winner; prize rolls forward
     Q3    KC 9 - LAR 10    Bob wins $300.00 (includes $200.00 rolled in)
     FINAL KC 17 - LAR 10   Cy wins $400.00

   Trivia ranking
     1. Ann  20 pts  <- winner
     2. Cy   20 pts
     3. Bob  18 pts
     4. Di   10 pts

   Flagged for the admin
     [rolled_over] Q2: nobody holds the winning square; $200.00 rolls into the next quarter
     [unpaid_winner] Q3: Bob won $300.00 but has not paid the buy-in
   ```
   `npm run rehearsal -- overtime` prints the same winners and flags, except FINAL reads `KC 17 - LAR 20` (overtime is included in the final score; the last digits are unchanged). Pinned mode overwrites the numbers drawn at lock with fixed ones inside the rehearsal only; the production lock code is unchanged.

## Yearly setup

1. Admin page: create a season, or use "Copy players from <last season>" to carry the player list over. Copy copies from the season currently selected in the season picker, so select the real prior season first, not a `TEST` one (every player gets a fresh token, so share the new links). Then set the teams, kickoff, squares per player, buy-in and payouts. The admin view warns if players x cap is not 100 or the payouts do not add up to the pot.
2. Load the starter questions for the kickoff year ("Load the YYYY starter questions"), draw the 20 + 1 questions, swap any you dislike. Settle the teams before drawing: the questions name the teams, so once questions are drawn the teams cannot change (colors can).
3. Add players and send each their link (or QR). Mark players paid as money arrives.

## Game-day checklist

- [ ] Two weeks ahead: pick any regular-season game and confirm the feed works. Create a throwaway season for those two teams (team abbreviations must match ESPN's, e.g. KC, LAR), named `TEST feed`, with the kickoff far in the future (the manual poll below ignores the kickoff), then, during or just after that game, ask the API to poll once and confirm scores appear (log in first, see Post-deploy verification step 2):
  ```bash
  curl -s -b /tmp/sq.jar -X POST "$SITE/api/admin/seasons/<season id>/poll"   # {"changedQuarters":["Q1",...]} when the feed matched the game
  ```
  An empty `changedQuarters` before any quarter has ended is normal; an error or a never-changing result during a live game means the team abbreviations or the feed need attention. Ignore the throwaway season afterwards.
- [ ] Lock manually before the anthem and coin toss; there is no auto-lock. Some trivia questions settle then, so answers must be frozen first. Nothing locks the game if you forget. The kickoff time is informational for players and starts score polling 15 minutes before it, so it must still be right, in the correct time zone. Automatic polling happens only on game day (`GAME_DAY_ET` in `netlify/lib/gameday.ts`); on any other day use the manual poll above.
- [ ] Before lock: check players x cap = 100 and everyone who should be in has a working link. Squares left empty can be confirmed at manual lock; they simply cannot win (their quarter's prize rolls over).
- [ ] At lock: see below.
- [ ] During the game: scores should arrive from ESPN automatically within about a minute of each quarter ending. If a quarter has no score a few minutes after it ended, enter it manually.
- [ ] After the game: enter the correct trivia answers (the admin view suggests answers for the score-based questions), void any bad question, then check the leaderboard and payouts.
- [ ] Settle: pay winners outside the app. Mark any decisions.

### What happens at lock

Locking is one-time and atomic. It records the lock time, draws random row and column numbers for each of the four boards, and writes an audit entry. From then on claims, releases and trivia answers are rejected, players see the numbers and everyone's answers, and the season cannot be edited. A second lock does nothing. Locking is manual only: the scheduled tick never locks a season, whatever the kickoff time. Manual lock warns about empty squares and needs confirmation.

### Scores

- The tick polls ESPN from 15 minutes before kickoff until a FINAL score exists, or for at most 12 hours after kickoff. A quarter is recorded when it ends (or the game is final). If the headline score and the per-period scores disagree, the game is not treated as final yet.
- Manual fallback: in the admin Scores section enter the cumulative score after each of Q1, Q2, Q3 and the final (team A, team B). Manual scores are never overwritten by the feed. Final includes overtime. Enter them in order: a later quarter entered before an earlier one shows "Waiting for Q…" and pays nothing until the earlier quarter's score is in, then everything (including rollovers) recomputes.
- A recorded payout decision stops counting if that quarter's score changes afterwards; record it again.
- Corrections by the feed after the fact are written to the audit log.

### Who decides

- Unpaid winner: the app flags a quarter (or the trivia prize) won by a player who has not paid. The admin decides (pay out, roll over, collect first) and records the decision in the admin page.
- Unclaimed Final: no one holds the winning square. The Q1-Q3 prizes roll forward automatically; an unclaimed Final cannot, so the admin decides what to do with that money and records it.
- Trivia tie: if the tie-break does not separate players, the admin decides the split.

### Re-issuing a token

If a player loses their link or it leaks: admin page, find the player, the player's reissue-link action. The old link stops working immediately; send the new one. Name changes: remove and re-add the player before the lock (removing deletes their squares and answers).

## Known limits

- The ESPN scoreboard (`site.api.espn.com`) is an unofficial feed: it can change or be down. Manual score entry is the supported fallback.
- The scheduled function runs on production deploys only, at most once a minute, so scores can arrive up to a minute after a quarter ends. It runs only on game day. For a new year's game, change `GAME_DAY_ET` and the tick's `schedule` together; `tests/tick.test.ts` checks that they agree.
- Overtime: the final score includes overtime; a quarter-winner is never recorded for overtime periods separately.
- The app tracks money; it does not move it.
- Netlify Database costs credits while active, and each deploy preview uses a database branch.
