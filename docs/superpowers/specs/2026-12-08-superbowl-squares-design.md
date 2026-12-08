# Super Bowl Squares — Design

Status: draft for approval. Date: 2026-12-08.
Marked **[My call]** = a decision the owner did not state; they should check it.

## 1. Intent and why

The owner runs a Super Bowl party game every year for about 20 friends, with a token amount of money at stake. They want a hosted online game where:

- Players join from their **own phones, from anywhere**.
- The owner is the **only administrator** and controls exactly who can play.
- Squares are first-come, first-served and can never be double-claimed.
- There is a **separate 100-square board for each quarter**.
- A **20-question Super Bowl trivia sheet** is played alongside, scored separately, with its own prize.
- The game **locks** at a time the owner chooses; after that nobody can change squares or answers, and everyone can see the locked state.
- Winners are worked out from the real NFL score, with minimal manual work.
- It is **reused every year**: teams, players, caps and questions change per season.

The prototype in `index.html` is a single-browser demo with no shared state, no accounts and no admin. It is replaced, not extended.

## 2. Goals

1. Fair: no player can gain an advantage through timing, sharing links, copying answers, or admin-side trickery that is not visible to everyone.
2. Simple for players: scan QR → pick squares → answer trivia. No passwords, no app install.
3. Low-effort for the admin: add players, set the season, lock, enter the few answers that cannot be automated.
4. Reusable each year with no rebuild.
5. Cheap to run (Netlify, a few dozen users, one night a year).

## 3. Non-goals

- Moving money, taking payments, or holding funds. The game only tracks "paid" and shows payout amounts.
- Public sign-up, or anyone other than the admin adding players.
- Native apps, push notifications, SMS or email delivery of links (later).
- Real-time sockets. Phones poll every few seconds.
- Automatic answers from play-by-play data (v1 uses final and quarter scores only).
- Supporting multiple simultaneous games or multiple admins.

## 4. Anti-goals (a failure even if it technically works)

- Two people hold the same square.
- A player sees others' trivia answers before the lock.
- Anyone, including the admin, can alter winners or answers without a visible record.
- A player can act as another player.
- Anything can be changed after lock by calling the server directly, even if the page hides the buttons.
- The admin has to babysit the game during the broadcast because the score feed failed.

## 5. Constraints

- Hosting is **Netlify** (owner has a plan that supports Netlify Database). Netlify gives no persistent server process or local disk, so state must live in a database.
- Database: **Netlify Database** (managed Postgres). Use `@netlify/database` and migration files in `netlify/database/migrations`. Do not use the legacy `@netlify/neon` extension. If the plan later cannot support it, any Postgres works with the same schema.
- Scheduled Functions run at most once per minute, have a ~30s limit, and run only on the production deploy.
- NFL.com has no official public API. The score feed is an unofficial source and may change; manual score entry is a required fallback.
- Phones are the primary device; the layout must work on a small screen.

## 6. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | One small Node server with a SQLite file | Simplest to reason about, but needs an always-on host with a persistent disk. **Rejected: Netlify has neither.** |
| B | Static page on a backend-as-a-service (Supabase/Firebase) | Live updates and auth built in. The access rules are easy to get subtly wrong, which is exactly the fairness risk; adds a second vendor. |
| C | Netlify Functions + a key-value store (Blobs) | Cheap. Poor fit: atomic "one owner per square" and counters are awkward; Netlify itself steers such data to Database. |
| **D (chosen)** | **Netlify Functions + Netlify Database (Postgres) + Scheduled Functions** | One platform. Database constraints and transactions enforce the fairness rules. Polling for live updates. |

Chosen after discussion with the owner: D. Alternatives for the database (Neon directly, Supabase, Firebase, Cloudflare D1) remain possible because the schema is plain Postgres.

## 7. Roles and access

- **Admin**: one person. Logs in at `/admin` with a password stored as a Netlify environment variable; session via signed, HTTP-only cookie. All admin endpoints verify this server-side.
- **Player**: no password. Each player has a **personal link** `/p/<token>` shown as a **QR code** by the admin once the player is added. The token is 128-bit random. The page stores it on the phone so reopening works.
  - A player only ever sees and edits their own data using their token.
  - The admin can **re-issue** a player's token (kills the old link/QR) if a link is shared or lost. **[My call]** Tokens are stored as-is so the admin can re-display the link; database access is admin-only.
  - Players cannot add themselves; an unknown token shows "not on the list".

## 8. Season setup (admin, once per year)

Fields, all editable until the lock:

- Season name/year; **Team A** and **Team B** names (the owner changes these every year) and which team is across the top vs down the side.
- **Kickoff time** (with timezone) — used for the safety auto-lock.
- **Squares per player per quarter** (integer). The cap applies **to each quarter's board separately**: with a cap of 5, a player takes 5 squares on each of the four boards (20 in all). The owner sets this; example: 20 players × 5 = 100 squares per board. The UI warns if players × cap < 100 (boards will have empty squares) or > 100 (not everyone can fill their quota).
- **Money** (display only): buy-in per player, payout for each of Q1, Q2 (halftime), Q3, Final, trivia prize. The game shows the pot and whether payouts add up.
- **Trivia**: pick 20 questions (see §11).
- **Players**: add by name (optionally an email/phone note for the admin's own reference). Adding a player generates their token/QR. Players can be removed before the lock; their squares and answers are then released/deleted.

A new season can copy the previous season's player list and settings. Old seasons stay archived and read-only.

## 9. The boards and squares

- Four boards per season: **Q1, Q2 (halftime), Q3, Final**. Each is 10×10.
- Before the lock: rows/columns show "?" (numbers not drawn). Players claim squares; each square shows the claimer's name to everyone, live (polling ~5s).
- **Claiming is atomic.** The database has a unique constraint on (board, row, column). A second claim fails and the phone is told "taken". The server also enforces the per-player-per-quarter cap in the same transaction.
- A player may **release** their own square before the lock (frees it for others). **[My call]**
- **Numbers** for each board are drawn by the **server** at lock time, one independent random permutation of 0–9 for each axis of each board (so the four boards have different numbers). The draw happens once and cannot be redone. Because numbers do not exist until the lock, nobody can pick squares around them.
- Rows follow Team A's last digit, columns Team B's (or per setup choice).

## 10. Locking

- The admin presses **Lock game**. The admin can also set the kickoff auto-lock: a Scheduled Function locks the game if it is not locked by kickoff **[My call]**; the admin can disable it. The check runs once a minute, so the lock may be up to a minute late, which is acceptable. It reads the kickoff time and the disable flag from the database on each run, so editing either takes effect immediately; times are stored in UTC and shown in the admin's timezone.
- **[My call]** The lock never refuses because boards are not full: the admin gets a warning listing the empty squares and confirms. Empty squares stay empty; they are not assigned to anyone.
- Lock is one atomic server step: set `locked_at`, draw the four boards' numbers. After `locked_at`, every write endpoint for squares and answers rejects with a "game locked" error. This is enforced in the server and database, not only in the UI.
- Locked state is clearly shown to players: a banner "🔒 Game locked at 6:25 PM", the boards with numbers and everyone's squares, and the full trivia sheet. **[My call]** After the lock, all players' trivia answers become visible to everyone (transparency); before the lock a player sees only their own.
- Unlock is not available. If the owner makes a mistake, they fix it via the admin override (logged), not by reopening play. **[My call]**

## 11. Trivia

- **Pool and draw:** a pool of about 40 candidate questions per year is drafted for the owner (popular prop-bet style: coin toss, first score, anthem length, halftime show, total points, MVP position, etc.). The game draws **20 at random once**, at season setup; every player gets the same 20. The admin can swap any question or redraw before the lock.
- **Question types** (keep to a few): multiple choice (2–5 options); over/under, which stores a line (e.g. 47.5) and has two answers; and a **numeric tie-break** (e.g., total combined points). **[My call]** The tie-break is an extra 21st question; the sheet has 20 scored questions plus the tie-break, which scores no point. Players must answer it to be eligible for a tie-break; leaving it blank means they lose any tie to someone who answered. The admin can **void** a question whose event never happens, and then nobody scores it.
- **Answering:** players answer on their phone; answers save as they go and are editable until the lock. No answer = no point.
- **Entering results:** during the game the admin marks the correct answer for each question as events happen. For questions derivable from the scoreboard (game winner, total points over/under, who leads at halftime, margin band), the game **suggests** the answer from the score feed and the admin confirms with one tap. Everything else is manual. **[My call]** Play-by-play automation is out of v1.
- **Scoring:** 1 point per correct answer. Leaderboard updates as results are entered.
- **Winner:** most correct answers. **Ties** go to the tie-break question: closest to the actual number wins; if still tied, the prize is split. **[My call]**
- Trivia has its own prize amount and is independent of the squares game.

## 12. Square winners and the score feed

- For each board, the winning square is the one at (Team A last digit, Team B last digit) of the **cumulative** score at the end of that quarter: Q1 end, Q2 end (halftime), Q3 end, and Final (**overtime points included in Final**) **[My call]**.
- A **Scheduled Function** runs every minute on game day, reads the score feed, and stores quarter-end scores when each period is complete. It is idempotent (re-running changes nothing).
- **Quarter-complete detection:** a quarter is complete when the feed reports that period as finished (period number and status). Halftime = end of period 2; Final = game status final, including any overtime. If the feed gives only running totals without a clean flag, the builder may use game status and period transitions, and the admin can always confirm manually. **[My call]**
- Score source: a small interface `getScores(season)` with one implementation against an unofficial public scoreboard feed (ESPN's public scoreboard JSON is the first one to try) and a **manual entry** implementation. The admin can always type or correct a quarter's score; every manual entry is logged. The feed's reliability and shape must be verified early (against any live NFL game) before the Super Bowl.
- If the winning square is **unclaimed**, the payout **rolls over to the next quarter's payout automatically** and the displayed payout amounts update; the roll cascades if consecutive squares are unclaimed. If the Final's square is unclaimed, the game flags it and the admin decides what happens to that money. **[My call]** (See §13 for what happens when the winner is an unpaid player.)
- Players see a "Winner" highlight on the board and a winners list as each quarter completes.

## 13. Money tracking

- Admin-only "paid" checkbox per player; players cannot edit it.
- Display only the buy-in total, each payout, and who won which payout. The game does not transfer money.
- Unpaid players: the admin may release their squares before the lock (their quota can then be reclaimed by others). Nothing automatic. **[My call]**
- **Unpaid winner (owner's decision):** if the winner of a quarter or of trivia is flagged unpaid, the game highlights it to the admin and the **admin decides** what happens to that payout. The game takes no automatic action. Players cannot be removed after the lock.
- **Unclaimed winning square (owner's decision):** the payout rolls over, as in §12.

## 14. Fairness and abuse protections (summary)

- Atomic claims via unique constraint; per-player cap enforced server-side.
- Personal unguessable links; admin can re-issue; players only access their own data.
- Server-side lock; no changes after `locked_at` by any endpoint except logged admin overrides of scores/answers.
- Numbers drawn server-side at lock; draw is one-time.
- Others' trivia answers hidden until lock.
- **Audit log:** every admin action that affects results (score entry/override, correct-answer entry/change, player add/remove/re-issue, lock) is recorded with timestamp, old and new value, and is visible to all players after the lock. **[My call]**
- Admin is allowed to play; because the admin enters answers and scores, the audit log is the safeguard.
- Basic rate limiting on token lookups.
- **Audit-log visibility [My call]:** after the lock, any player with a valid link can read the log, which lists every admin action affecting results or membership (score entry, answer entry/change, voids, lock, player add/remove/token re-issue) with timestamps and old/new values. It shows players by display name only, never links or tokens.

## 15. Architecture and data (guidance, not a prescription)

- Static front end (plain HTML/JS, mobile first) served by Netlify. Two views: player (`/p/<token>`) and admin (`/admin`).
- Netlify Functions (TypeScript) for the API; a Scheduled Function for score polling and the kickoff auto-lock.
- Tables, roughly: `seasons`, `players` (token), `boards` (season, quarter, row_numbers, col_numbers), `squares` (board, row, col, player; UNIQUE(board,row,col)), `questions` (pool), `season_questions`, `answers` (player, question; UNIQUE), `results` (correct answer per season question), `scores` (per quarter), `audit_log`, `payouts`.
- The admin QR is generated client-side from the player link.
- Local dev with `netlify dev`; tests use an in-memory database per Netlify's testing guidance.
- Replace the prototype `index.html`; keep the existing look only if it is cheap (not required).

## 15a. Visual design

Owner's direction: **sleek, professional, easy to use**, using each season's **team logos and team colors**.

- **Teams drive the look.** When the admin picks the two teams for a season, the game fetches each team's **logo and primary/secondary colors** and themes the whole app from them: headers, row/column labels, highlights, winner glow. Team A and Team B each keep their own color on their own axis, so the board reads at a glance. **[My call]** Default source is the team data in the score feed (ESPN's scoreboard data includes logo URLs and colors); the admin can override a color or upload a logo, and a clean text/initials badge is the fallback if a logo is missing. Logos are copied into the site's own storage at setup so the page doesn't depend on a third party being up on game night.
- **Legibility over decoration.** Text on any team color must meet readable contrast (WCAG AA); if a team color fails, the app uses a darker/lighter tint or white/black text automatically. Two near-identical team colors (e.g., both blue) trigger a fallback accent for one team.
- **Mobile first.** One thumb-friendly layout: a sticky header with both team logos and the live score; tabs for **Squares** (Q1/Q2/Q3/Final switcher), **Trivia**, **Winners**. Large tap targets for squares (zoom/pinch or a scrollable board so 100 cells stay tappable on a small phone); a clear confirmation before claiming; instant "taken" feedback.
- **Clear states.** Unmistakable visuals for: my squares vs. others' squares vs. open squares; "🔒 Game locked" banner with the lock time; winning square highlight; quarter complete vs. in progress; trivia answered / unanswered / locked.
- **Admin screen** shares the same styling but is organized as a short checklist: Setup → Players & QR codes → Questions → Lock → Enter results/payouts.
- **Look and feel:** modern, uncluttered, generous spacing, one clean type family, subtle motion only (e.g., a winner highlight), dark text on light surfaces with team colors as accents. Light/dark mode is optional. **[My call]**
- **Logos and trademark note:** the logos are used only inside a private, invite-only friends' game with no sales or advertising. The builder should still avoid presenting the site as NFL-affiliated.
- The builder produces a mockup of the board and the trivia sheet for the owner to react to before the full build. **[My call]**

## 16. Testing expectations

- A **concurrency test**: many simultaneous claims of the same square yield exactly one winner.
- Cap enforcement (including release/reclaim and concurrent claims by one player).
- Everything that writes rejects after lock; the lock and number draw are atomic and one-time.
- Winner calculation including overtime, zero digits, and unclaimed winning squares.
- Trivia scoring and tie-break.
- Score-feed adapter tested against recorded responses plus the manual fallback; try it live on a regular-season game before the Super Bowl.
- A full rehearsal with a fake season and 3–4 test players before the real one.

## 17. Left to the builder

Exact schema and endpoint shapes, UI styling, polling interval (target ~5s), token format, QR library, how to structure the score-feed adapter, the 40-question starter pool wording, and the choice of Drizzle vs raw SQL.

## 18. Risks

- **Score feed is unofficial** and could change or lag. Mitigation: manual fallback, early live test, admin logging.
- **Admin is also a player and a single point of failure.** Mitigation: audit log, visible overrides.
- **Netlify plan/credits or Database availability.** Mitigation: the schema is plain Postgres and can move to Neon.
