import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import jsQR from 'jsqr'

// The harness serves netlify.toml's Content-Security-Policy: any violation fails the test (final review M3).
const cspViolations: string[] = []
test.beforeEach(({ page }) => {
  cspViolations.length = 0
  page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) cspViolations.push(m.text()) })
})
test.afterEach(() => { expect(cspViolations).toEqual([]) })

type Seed = { seasonId: number; players: Record<'dana' | 'marcus' | 'kim', string> }
const PASSWORD = 'e2e-admin-password' // the harness's ADMIN_PASSWORD

async function reset(request: APIRequestContext, opts: { trivia?: boolean; squaresPerPlayer?: number } = {}): Promise<Seed> {
  const r = await request.post('/__test/reset', { data: opts })
  expect(r.ok()).toBe(true)
  return r.json()
}
async function admin(request: APIRequestContext, method: string, path: string, body?: unknown) {
  const r = await request.post('/__test/admin', { data: { method, path, body } })
  expect(r.status(), await r.text()).toBe(200)
  return r.json()
}
const view = (request: APIRequestContext, s: Seed) => admin(request, 'GET', `/api/admin/seasons/${s.seasonId}`)
async function asPlayer(request: APIRequestContext, token: string, path: string, data: unknown) {
  const r = await request.post(`/api/player/${path}`, { data, headers: { 'x-player-token': token } })
  expect(r.ok(), await r.text()).toBe(true)
}

async function login(page: Page, s?: Seed) {
  await page.goto(s ? `/admin#season=${s.seasonId}` : '/admin')
  await page.getByLabel('Admin password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Log in' }).click()
  await expect(page.locator('#app')).toBeVisible()
  if (s) await expect(page.locator('#season-name')).toContainText(`E2E`)
}
const step = (page: Page, id: string) => page.locator(`#step-${id}`)

/** Screenshot the rendered QR and decode it with a real QR reader (jsQR). */
async function decodeQr(page: Page, qr: Locator): Promise<string | null> {
  const png = (await qr.screenshot()).toString('base64')
  const img = await page.evaluate(async (b64) => {
    const el = new Image()
    el.src = `data:image/png;base64,${b64}`
    await el.decode()
    const c = document.createElement('canvas')
    c.width = el.naturalWidth; c.height = el.naturalHeight
    const ctx = c.getContext('2d')!
    ctx.drawImage(el, 0, 0)
    return { w: c.width, h: c.height, data: Array.from(ctx.getImageData(0, 0, c.width, c.height).data) }
  }, png)
  return jsQR(Uint8ClampedArray.from(img.data), img.w, img.h)?.data ?? null
}

test('a wrong password shows an error; the right one opens the five-step checklist; log out returns to the login', async ({ page, request }) => {
  const s = await reset(request)
  await page.goto('/admin')
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/)
  await expect(page.locator('meta[name=referrer]')).toHaveAttribute('content', 'no-referrer')
  await expect(page.locator('#app')).toBeHidden()

  await page.getByLabel('Admin password').fill('not-the-password')
  await page.getByRole('button', { name: 'Log in' }).click()
  await expect(page.getByRole('alert')).toContainText('Wrong password')
  await expect(page.locator('#app')).toBeHidden()

  await page.getByLabel('Admin password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Log in' }).click()
  await expect(page.locator('#app')).toBeVisible()
  await expect(page.locator('.step:not(.log) > h2')).toHaveText([
    /1\. Setup/, /2\. Players and QR codes/, /3\. Questions/, /4\. Lock game/, /5\. Results and payouts/,
  ])
  await expect(page.locator('#season-name')).toContainText(`E2E`)
  // The latest season opens by default; this test's season is the latest.
  await expect(step(page, 'players')).toContainText('Dana Reyes')
  expect(await page.evaluate(() => document.cookie)).not.toContain('admin_session') // HttpOnly

  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByLabel('Admin password')).toBeVisible()
  await page.reload()
  await expect(page.getByLabel('Admin password')).toBeVisible()
  await expect(page.locator('#app')).toBeHidden()
  void s
})

test('adding Mike then mike shows the duplicate-name error', async ({ page, request }) => {
  const s = await reset(request)
  await login(page, s)
  const players = step(page, 'players')
  await players.getByLabel('Player name').fill('Mike')
  await players.getByRole('button', { name: 'Add player' }).click()
  await expect(players.locator('.pl', { hasText: 'Mike' })).toHaveCount(1)
  await players.getByLabel('Player name').fill('mike')
  await players.getByRole('button', { name: 'Add player' }).click()
  await expect(players.getByRole('alert')).toContainText('Name already taken')
  await expect(players.locator('.pl', { hasText: /mike/i })).toHaveCount(1)
  expect((await view(request, s)).players.map((p: { name: string }) => p.name)).toEqual(['Dana Reyes', 'Marcus Thompson', 'Kim Park', 'Mike'])
})

test('adding a player shows a QR code that decodes to the displayed link; copy link and re-issue work', async ({ page, request, context, baseURL }) => {
  const s = await reset(request)
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await login(page, s)
  const players = step(page, 'players')
  await players.getByLabel('Player name').fill('Jo Lee')
  await players.getByRole('button', { name: 'Add player' }).click()

  const card = page.locator('#qrcard')
  await expect(card).toContainText('Jo Lee')
  const jo = (await view(request, s)).players.find((p: { name: string }) => p.name === 'Jo Lee')
  const link = `${baseURL}/p/${jo.token}`
  await expect(card.locator('code')).toHaveText(link)
  expect(await decodeQr(page, card.locator('svg.qr-code'))).toBe(link)

  await card.getByRole('button', { name: 'Copy link' }).click()
  await expect(card).toContainText('Copied')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link)

  // Another player's QR from the list.
  await players.locator('.pl', { hasText: 'Kim Park' }).getByRole('button', { name: 'Show QR for Kim Park' }).click()
  await expect(card).toContainText('Kim Park')
  expect(await decodeQr(page, card.locator('svg.qr-code'))).toBe(`${baseURL}/p/${s.players.kim}`)

  // Re-issue asks first, then kills the old link and shows the new one.
  await card.getByRole('button', { name: 'Re-issue' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('old link')
  await dialog.getByRole('button', { name: 'Re-issue link' }).click()
  await expect(card.locator('code')).not.toHaveText(`${baseURL}/p/${s.players.kim}`)
  const kim = (await view(request, s)).players.find((p: { name: string }) => p.name === 'Kim Park')
  expect(kim.token).not.toBe(s.players.kim)
  await expect(card.locator('code')).toHaveText(`${baseURL}/p/${kim.token}`)
  expect(await decodeQr(page, card.locator('svg.qr-code'))).toBe(`${baseURL}/p/${kim.token}`)

  // Paid toggle.
  const paid = players.getByRole('switch', { name: 'Paid: Dana Reyes' })
  await expect(paid).toHaveAttribute('aria-checked', 'false')
  await paid.click()
  await expect(paid).toHaveAttribute('aria-checked', 'true')
  await expect.poll(async () => (await view(request, s)).players.find((p: { name: string }) => p.name === 'Dana Reyes').paid).toBe(true)
  await expect(players).toContainText('Paid: 1 of 4')
})

test('the cap warning appears when 19 players are listed', async ({ page, request }) => {
  const s = await reset(request) // 3 players, 5 squares each
  for (let i = 4; i <= 18; i++) await admin(request, 'POST', `/api/admin/seasons/${s.seasonId}/players`, { name: `Player ${i}` })
  await login(page, s)
  const warnings = page.locator('#warnings')
  await expect(warnings).toContainText('18 players x 5 squares each = 90 squares')
  await step(page, 'players').getByLabel('Player name').fill('Player 19')
  await step(page, 'players').getByRole('button', { name: 'Add player' }).click()
  await expect(warnings).toContainText('19 players x 5 squares each = 95 squares; the board has 100, so it will not fill.')
  await expect(step(page, 'setup')).toContainText('19 players x 5 = 95 squares per board. 5 squares will stay empty on each quarter.')
  await expect(step(page, 'players').locator('h2 .chip')).toHaveText('19 added')

  // Live: the cap stepper updates the heads-up before saving; saving updates the server warning.
  await step(page, 'setup').getByRole('button', { name: 'More squares per player' }).click()
  await expect(step(page, 'setup')).toContainText('19 players x 6 = 114 squares per board')
  await step(page, 'setup').getByRole('button', { name: 'Save setup' }).click()
  await expect(warnings).toContainText('19 players x 6 squares each = 114 squares; the board has 100, so it will be over-subscribed.')
  expect((await view(request, s)).season.squaresPerPlayer).toBe(6)
})

test('locking shows the empty-square confirmation first; after locking edits are disabled and there is no unlock', async ({ page, request }) => {
  const s = await reset(request)
  await asPlayer(request, s.players.dana, 'claim', { quarter: 'Q1', row: 0, col: 0 })
  await login(page, s)
  const lockStep = step(page, 'lock')
  await expect(lockStep).toContainText('399 of 400 squares are empty')

  await lockStep.getByRole('button', { name: 'Lock game now' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('399 of 400 squares are empty')
  await expect(dialog).toContainText('Q1 99')
  await expect(dialog).toContainText('cannot be undone')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
  expect((await view(request, s)).season.locked).toBe(false)

  await lockStep.getByRole('button', { name: 'Lock game now' }).click()
  await dialog.getByRole('button', { name: 'Lock with 399 empty squares' }).click()
  await expect(lockStep).toContainText('Locked at')
  expect((await view(request, s)).season.locked).toBe(true)
  await expect(page.getByRole('button', { name: /lock game now/i })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /unlock/i })).toHaveCount(0)
  await expect(step(page, 'players').getByLabel('Player name')).toBeDisabled()
  await expect(step(page, 'setup').getByRole('button', { name: 'Save setup' })).toBeDisabled()
  await expect(step(page, 'questions').getByRole('button', { name: 'Redraw' })).toHaveCount(0)
  await expect(page.locator('#audit')).toContainText('lock')
})

test('a re-check on lock (409) shows the fresh empty-square count and asks again', async ({ page, request }) => {
  const s = await reset(request)
  await login(page, s)
  let first = true
  await page.route('**/api/admin/seasons/*/lock', async (route) => {
    if (!first) return route.continue()
    first = false
    await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'CONFLICT', message: 'x', emptySquares: { Q1: 98, Q2: 100, Q3: 100, FINAL: 100 } }) })
  })
  await step(page, 'lock').getByRole('button', { name: 'Lock game now' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Lock with 400 empty squares' }).click()
  await expect(dialog).toContainText('398 of 400 squares are empty')
  expect((await view(request, s)).season.locked).toBe(false)
  await dialog.getByRole('button', { name: 'Lock with 398 empty squares' }).click()
  await expect(dialog).toBeHidden()
  await expect.poll(async () => (await view(request, s)).season.locked).toBe(true)
})

test('a suggested answer is pre-filled but not saved until confirmed; void needs a confirm', async ({ page, request }) => {
  const s = await reset(request)
  await admin(request, 'POST', `/api/admin/seasons/${s.seasonId}/questions/1/swap`, {
    custom: { kind: 'mc', prompt: 'Who wins the game?', options: [{ key: 'A', label: '{A}' }, { key: 'B', label: '{B}' }], autoKey: 'WINNER' },
  })
  await admin(request, 'POST', `/api/admin/seasons/${s.seasonId}/lock`, { confirmEmpty: true })
  await admin(request, 'PUT', `/api/admin/seasons/${s.seasonId}/scores/FINAL`, { a: 24, b: 17 })
  await login(page, s)

  const q1 = step(page, 'results').locator('.tr[data-pos="1"]')
  await expect(q1.locator('.sug')).toContainText('Suggested from score: Seahawks')
  await expect(q1.getByRole('button', { name: 'Seahawks' })).toHaveClass(/\bdraft\b/)
  await expect(q1.getByRole('button', { name: 'Seahawks' })).not.toHaveClass(/\bsel\b/)
  await page.waitForTimeout(1500)
  let q = (await view(request, s)).trivia.questions.find((x: { position: number }) => x.position === 1)
  expect(q.correct).toBeUndefined()

  await q1.getByRole('button', { name: 'Confirm' }).click()
  await expect(q1.getByRole('button', { name: 'Seahawks' })).toHaveClass(/\bsel\b/)
  q = (await view(request, s)).trivia.questions.find((x: { position: number }) => x.position === 1)
  expect(q.correct).toBe('A')
  await expect(q1.locator('.sug')).toHaveCount(0)

  // Changing a saved answer is a draft until "Save answer".
  await q1.getByRole('button', { name: 'Chiefs' }).click()
  await expect(q1.getByRole('button', { name: 'Chiefs' })).toHaveClass(/\bdraft\b/)
  expect((await view(request, s)).trivia.questions.find((x: { position: number }) => x.position === 1).correct).toBe('A')
  await q1.getByRole('button', { name: 'Save answer' }).click()
  await expect(q1.getByRole('button', { name: 'Chiefs' })).toHaveClass(/\bsel\b/)
  expect((await view(request, s)).trivia.questions.find((x: { position: number }) => x.position === 1).correct).toBe('B')

  const q2 = step(page, 'results').locator('.tr[data-pos="2"]')
  await q2.getByRole('button', { name: 'Void' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Nobody scores')
  await dialog.getByRole('button', { name: 'Void question' }).click()
  await expect(q2).toContainText('Voided')
  expect((await view(request, s)).trivia.questions.find((x: { position: number }) => x.position === 2).voided).toBe(true)
  await expect(page.locator('#audit')).toContainText('trivia.void')
})

test('a flagged unpaid winner shows a decision field; entering a score manually and saving a decision note', async ({ page, request }) => {
  const s = await reset(request)
  await asPlayer(request, s.players.dana, 'claim', { quarter: 'Q1', row: 0, col: 0 })
  await admin(request, 'POST', `/api/admin/seasons/${s.seasonId}/lock`, { confirmEmpty: true })
  const v = await view(request, s)
  const a = 10 + v.boards.Q1.rowNumbers[0], b = v.boards.Q1.colNumbers[0]
  await login(page, s)

  const results = step(page, 'results')
  await results.getByLabel('Quarter', { exact: true }).selectOption('Q1')
  await results.getByLabel('SEA score', { exact: true }).fill(String(a))
  await results.getByLabel('KC score', { exact: true }).fill(String(b))
  await results.getByRole('button', { name: 'Save Q1 score' }).click()
  await expect(results.locator('.kv', { hasText: 'Q1 end' })).toContainText(`SEA ${a} - KC ${b}`)

  const decision = results.locator('.decision[data-quarter="Q1"]')
  await expect(decision).toContainText('Unpaid winner: Dana Reyes')
  await decision.getByLabel('Decision note for Q1').fill('Dana paid in cash at the party; pay out.')
  await decision.getByRole('button', { name: 'Save decision' }).click()
  await expect(results.locator('.decision[data-quarter="Q1"]')).toHaveCount(0)
  await expect(results).toContainText('Dana paid in cash at the party; pay out.')
  const after = await view(request, s)
  expect(after.decisions.map((d: { quarter: string; note: string }) => [d.quarter, d.note])).toEqual([['Q1', 'Dana paid in cash at the party; pay out.']])
  expect(after.scores.Q1).toMatchObject({ a, b, source: 'manual' })
  await expect(page.locator('#audit')).toContainText('payout_decision')
  await expect(page.locator('#audit')).toContainText('score_manual')
})

test('setup: a new season is created from the NFL team list with colours and logos', async ({ page, request }) => {
  await reset(request)
  await login(page)
  await page.getByRole('button', { name: 'New season' }).click()
  const setup = step(page, 'setup')
  await setup.getByLabel('Season name').fill('Rehearsal 2027')
  await setup.getByLabel('Team A (down the side)').selectOption('PHI')
  await setup.getByLabel('Team B (across the top)').selectOption('BUF')
  await expect(setup.locator('.pv').first()).toContainText('Eagles')
  await setup.getByLabel('Kickoff (your timezone)').fill('2027-02-14T17:30')
  await setup.getByRole('button', { name: 'Save setup' }).click()
  await expect(page.locator('#season-name')).toContainText('Rehearsal 2027')
  const seasons = await admin(request, 'GET', '/api/admin/seasons')
  const id = seasons[0].id
  const v = await admin(request, 'GET', `/api/admin/seasons/${id}`)
  expect(v.season.name).toBe('Rehearsal 2027')
  expect(v.season.teams.A).toMatchObject({ key: 'PHI', name: 'Eagles' })
  expect(v.season.teams.B).toMatchObject({ key: 'BUF', name: 'Bills' })
  await expect.poll(async () => (await admin(request, 'GET', `/api/admin/seasons/${id}`)).season.teams.A.logoKey).toBe('logos/PHI')
})

test('player names are rendered as text in the admin page, never as HTML', async ({ page, request }) => {
  const s = await reset(request)
  await admin(request, 'POST', `/api/admin/seasons/${s.seasonId}/players`, { name: '<b id=x>Bo</b>' })
  await login(page, s)
  await expect(step(page, 'players').locator('.pl', { hasText: '<b id=x>Bo</b>' })).toHaveCount(1)
  await expect(page.locator('#x')).toHaveCount(0)
})

test('an unpaid trivia winner gets a decision field; saving the note clears it and is audited', async ({ page, request }) => {
  const s = await reset(request)
  const before = await view(request, s)
  const q1 = before.trivia.questions.find((q: { position: number }) => q.position === 1)
  const value = q1.kind === 'mc' ? String(q1.options[0].key) : q1.kind === 'ou' ? 'over' : '7'
  await asPlayer(request, s.players.dana, 'answer', { questionId: q1.id, value })
  await admin(request, 'POST', `/api/admin/seasons/${s.seasonId}/lock`, { confirmEmpty: true })
  await admin(request, 'PUT', `/api/admin/seasons/${s.seasonId}/questions/${q1.id}/correct`, { correct: value })
  for (const q of before.trivia.questions.filter((x: { position: number }) => x.position !== 1)) {
    await admin(request, 'POST', `/api/admin/seasons/${s.seasonId}/questions/${q.id}/void`, {})
  }
  expect((await view(request, s)).trivia).toMatchObject({ triviaComplete: true, unpaidWinner: true, needsAdminDecision: true })
  await login(page, s)

  const results = step(page, 'results')
  const decision = results.locator('.decision[data-quarter="TRIVIA"]')
  await expect(decision).toContainText('Unpaid winner: Dana Reyes (Trivia, $10).')
  await decision.getByLabel('Decision note for Trivia').fill('Dana settles up before payout.')
  await decision.getByRole('button', { name: 'Save decision' }).click()
  await expect(results.locator('.decision[data-quarter="TRIVIA"]')).toHaveCount(0)
  await expect(results).toContainText('Dana settles up before payout.')
  const after = await view(request, s)
  expect(after.trivia).toMatchObject({ needsAdminDecision: false, decided: true })
  expect(after.decisions.map((d: { quarter: string; note: string }) => [d.quarter, d.note])).toEqual([['TRIVIA', 'Dana settles up before payout.']])
  await expect(page.locator('#audit li', { hasText: 'payout_decision' })).toContainText('TRIVIA')
  // Players never see payout decisions.
  const pv = await (await request.get('/api/player/view', { headers: { 'x-player-token': s.players.marcus } })).json()
  expect(pv.audit.map((e: { action: string }) => e.action)).not.toContain('payout_decision')
  expect(JSON.stringify(pv)).not.toContain('settles up')
})

test('the swap / custom question form keeps what was typed when a poll re-renders the page', async ({ page, request }) => {
  const s = await reset(request)
  await login(page, s)
  const questions = step(page, 'questions')
  await questions.getByRole('button', { name: 'Swap a question' }).click()
  await questions.getByRole('button', { name: 'Swap question 2', exact: true }).click()
  const pool = questions.locator('#swap-pool')
  const third = await pool.locator('option').nth(2).getAttribute('value')
  await pool.selectOption(third!)
  await questions.locator('#custom-kind').selectOption('ou')
  await questions.locator('#custom-extra').fill('7.5')
  await questions.locator('#custom-prompt').fill('Touchdowns in the first half')

  // Another player's claim changes the admin view; the next poll re-renders every step.
  await asPlayer(request, s.players.marcus, 'claim', { quarter: 'Q3', row: 4, col: 4 })
  await expect(step(page, 'lock')).toContainText('399 of 400 squares are empty', { timeout: 10_000 })

  await expect(questions.locator('#custom-prompt')).toHaveValue('Touchdowns in the first half')
  await expect(questions.locator('#custom-prompt')).toBeFocused()
  await expect(questions.locator('#custom-extra')).toHaveValue('7.5')
  await expect(questions.locator('#custom-kind')).toHaveValue('ou')
  await expect(pool).toHaveValue(third!)

  await questions.getByRole('button', { name: 'Use my question' }).click()
  await expect(questions.locator('#custom-prompt')).toHaveCount(0)
  const q2 = (await view(request, s)).trivia.questions.find((q: { position: number }) => q.position === 2)
  expect(q2).toMatchObject({ prompt: 'Touchdowns in the first half', kind: 'ou', line: 7.5 })
})

test('the confirm sheet starts on Cancel and gives focus back on close; error toasts are alerts (final review M5)', async ({ page, request }) => {
  const s = await reset(request)
  await login(page, s)
  const lockBtn = step(page, 'lock').getByRole('button', { name: 'Lock game now' })
  await lockBtn.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(lockBtn).toBeFocused()
  expect((await view(request, s)).season.locked).toBe(false)

  await page.route('**/api/admin/seasons/*/lock', (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'INTERNAL' }) }))
  await lockBtn.click()
  await dialog.getByRole('button', { name: /^Lock with/ }).click()
  await expect(page.locator('#toast')).toBeVisible()
  await expect(page.locator('#toast')).toHaveAttribute('role', 'alert')
})

test('there is no auto-lock: the lock step warns the admin to lock before the anthem and coin toss', async ({ page, request }) => {
  const s = await reset(request)
  await login(page, s)
  const lockStep = step(page, 'lock')
  await expect(lockStep.locator('#manual-lock')).toContainText('Nothing locks the game for you')
  await expect(lockStep).toContainText('before the anthem and coin toss')
  await expect(lockStep.getByRole('switch')).toHaveCount(0)
  await expect(page.locator('#app')).not.toContainText(/auto-lock/i)
})

test('teams cannot change once questions are drawn; the server refusal is shown and colors still save (final review C2)', async ({ page, request }) => {
  const s = await reset(request, { trivia: false })
  await login(page, s)
  const setup = step(page, 'setup')
  await expect(setup.getByLabel('Team A (down the side)')).toBeEnabled()
  await setup.getByLabel('Team A (down the side)').selectOption('PHI')
  // Questions get drawn (e.g. in another tab) before this save lands.
  await admin(request, 'POST', `/api/admin/seasons/${s.seasonId}/questions/draw`, {})
  await setup.getByRole('button', { name: 'Save setup' }).click()
  await expect(setup.locator('#setup-error')).toContainText("Teams can't change after questions are drawn, because the questions name the teams. Colors and logos can still change. To use different teams, start a new season.")
  expect((await view(request, s)).season.teams.A.key).toBe('SEA')

  await page.reload()
  await expect(page.locator('#app')).toBeVisible()
  await expect(setup.getByLabel('Team A (down the side)')).toBeDisabled()
  await expect(setup.getByLabel('Team B (across the top)')).toBeDisabled()
  await expect(setup.locator('#teams-fixed')).toContainText("Teams can't change after questions are drawn")
  await expect(setup.getByRole('button', { name: /across$/ }).first()).toBeDisabled()
  await setup.getByLabel('Team A main colour').evaluate((el: HTMLInputElement) => {
    el.value = '#123456'
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await setup.getByRole('button', { name: 'Save setup' }).click()
  await expect.poll(async () => (await view(request, s)).season.teams.A.color).toBe('#123456')
})

test('a later quarter scored before an earlier one shows "Waiting for Q1" with no amount (final review C1)', async ({ page, request }) => {
  const s = await reset(request)
  await admin(request, 'POST', `/api/admin/seasons/${s.seasonId}/lock`, { confirmEmpty: true })
  await admin(request, 'PUT', `/api/admin/seasons/${s.seasonId}/scores/Q2`, { a: 10, b: 7 })
  await login(page, s)
  const q2 = step(page, 'results').locator('.pay', { hasText: 'Q2' })
  await expect(q2).toContainText('Waiting for Q1')
  await expect(q2.locator('.m')).toHaveText('—')
})
