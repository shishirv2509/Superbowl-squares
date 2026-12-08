import { expect, test, type APIRequestContext, type Page } from '@playwright/test'

// The harness serves netlify.toml's Content-Security-Policy: any violation fails the test (final review M3).
const cspViolations: string[] = []
test.beforeEach(({ page }) => {
  cspViolations.length = 0
  page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) cspViolations.push(m.text()) })
})
test.afterEach(() => { expect(cspViolations).toEqual([]) })

type Seed = { seasonId: number; players: Record<'dana' | 'marcus' | 'kim', string> }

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
async function asPlayer(request: APIRequestContext, token: string, path: string, data: unknown) {
  return request.post(`/api/player/${path}`, { data, headers: { 'x-player-token': token } })
}
const lock = (request: APIRequestContext, s: Seed) =>
  admin(request, 'POST', `/api/admin/seasons/${s.seasonId}/lock`, { confirmEmpty: true })
const cell = (page: Page, row: number, col: number) => page.locator(`#board [data-cell="${row},${col}"]`)

/**
 * Lets a test hold one poll: the next GET /api/player/view is answered by the server at once
 * (so its data is from *before* whatever the test does next) but delivered to the page only on release().
 */
/** Freeze the page clock so the 5 s poll only runs when the test calls page.clock.runFor(). */
async function freezeClock(page: Page) {
  const t0 = Date.now()
  await page.clock.install({ time: t0 })
  return () => page.clock.pauseAt(t0 + 1000)
}

async function holdNextView(page: Page) {
  let armed = false
  let fetched!: () => void, release!: () => void
  let fetchedP = Promise.resolve(), gate = Promise.resolve()
  await page.route('**/api/player/view', async (route) => {
    if (!armed) return route.continue()
    armed = false
    const response = await route.fetch()
    fetched()
    await gate
    await route.fulfill({ response })
  })
  return {
    arm() {
      armed = true
      fetchedP = new Promise((r) => { fetched = r })
      gate = new Promise((r) => { release = r })
      return fetchedP
    },
    release: () => release(),
  }
}

async function claimViaUi(page: Page, row: number, col: number) {
  await cell(page, row, col).click()
  const sheet = page.getByRole('dialog')
  await expect(sheet).toBeVisible()
  await expect(sheet).toContainText('Claim this square?')
  await sheet.getByRole('button', { name: 'Claim square' }).click()
}

test('pages are served with the netlify.toml security headers (final review M3)', async ({ page }) => {
  const res = await page.goto('/p/' + '0'.repeat(32))
  const h = res!.headers()
  expect(h['content-security-policy']).toContain("script-src 'self'")
  expect(h['content-security-policy']).toContain("frame-ancestors 'none'")
  expect(h['x-content-type-options']).toBe('nosniff')
  expect(h['referrer-policy']).toBe('no-referrer')
})

test('opening a player link shows the name, both team logos and the Q1 board; token kept out of URLs', async ({ page, request }) => {
  const s = await reset(request)
  const apiRequests: { url: string; token: string | null }[] = []
  page.on('request', (r) => { if (r.url().includes('/api/player/')) apiRequests.push({ url: r.url(), token: r.headers()['x-player-token'] ?? null }) })
  await page.goto(`/p/${s.players.dana}`)

  await expect(page.getByTestId('me')).toContainText('Dana Reyes')
  const logoA = page.locator('header .tm.a .logo')
  await expect(logoA).toBeVisible()
  expect(await logoA.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
  await expect(page.locator('header .tm.b .logo')).toHaveText('KC') // no logo stored: monogram badge
  await expect(page.locator('header .tm.a')).toContainText('SEAHAWKS')
  await expect(page.locator('header .tm.b')).toContainText('CHIEFS')

  await expect(page.locator('#seg button.on')).toContainText('Q1')
  await expect(page.locator('#board [data-cell]')).toHaveCount(100)
  await expect(page.locator('#board thead th.num')).toHaveText(Array(10).fill('?'))
  await expect(page.locator('#banner')).toContainText('Numbers are drawn at lock')

  const box = await cell(page, 0, 0).boundingBox()
  expect(box!.width).toBeGreaterThanOrEqual(44)
  expect(box!.height).toBeGreaterThanOrEqual(44)

  expect(await page.evaluate(() => localStorage.getItem('squares.token'))).toBe(s.players.dana)
  expect(apiRequests.length).toBeGreaterThan(0)
  for (const r of apiRequests) {
    expect(r.url).not.toContain(s.players.dana)
    expect(r.token).toBe(s.players.dana)
  }

  // Polling: another player's claim shows up without a reload, as their initials.
  expect((await asPlayer(request, s.players.marcus, 'claim', { quarter: 'Q1', row: 2, col: 2 })).ok()).toBe(true)
  await expect(cell(page, 2, 2)).toHaveText('MT', { timeout: 8000 })
  await expect(cell(page, 2, 2)).toHaveClass(/\both\b/)
})

test('tapping an open square asks to confirm, then the square turns mine; mine can be released', async ({ page, request }) => {
  const s = await reset(request)
  await page.goto(`/p/${s.players.dana}`)
  await expect(page.locator('#metaL')).toContainText('0 of 5')

  await cell(page, 4, 3).click()
  await expect(page.getByRole('dialog')).toContainText('Claim this square?')
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(cell(page, 4, 3)).toHaveClass(/\bopen\b/)

  await claimViaUi(page, 4, 3)
  await expect(cell(page, 4, 3)).toHaveClass(/\bmine\b/)
  await expect(cell(page, 4, 3)).toHaveText('ME')
  await expect(page.locator('#metaL')).toContainText('1 of 5')

  // Other quarters are separate boards.
  await page.locator('#seg button', { hasText: 'Q2' }).click()
  await expect(cell(page, 4, 3)).toHaveClass(/\bopen\b/)
  await page.locator('#seg button', { hasText: 'Q1' }).click()

  await cell(page, 4, 3).click()
  await expect(page.getByRole('dialog')).toContainText('Release this square?')
  await page.getByRole('dialog').getByRole('button', { name: 'Release square' }).click()
  await expect(cell(page, 4, 3)).toHaveClass(/\bopen\b/)
})

test('a square claimed by someone else in the meantime shows "taken" and the board refreshes', async ({ page, request }) => {
  const s = await reset(request)
  await page.goto(`/p/${s.players.dana}`)
  await expect(cell(page, 5, 5)).toHaveClass(/\bopen\b/)
  await cell(page, 5, 5).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  // Marcus takes it while Dana is looking at the confirm sheet.
  expect((await asPlayer(request, s.players.marcus, 'claim', { quarter: 'Q1', row: 5, col: 5 })).ok()).toBe(true)
  await page.getByRole('dialog').getByRole('button', { name: 'Claim square' }).click()

  await expect(page.locator('#toast')).toBeVisible()
  await expect(page.locator('#toast')).toContainText(/taken/i)
  await expect(page.locator('#toast')).toContainText('Marcus')
  await expect(cell(page, 5, 5)).toHaveText('MT')
  await expect(cell(page, 5, 5)).toHaveClass(/\both\b/)
})

test('the per-quarter cap is explained when the server refuses a claim', async ({ page, request }) => {
  const s = await reset(request, { squaresPerPlayer: 1 })
  await page.goto(`/p/${s.players.dana}`)
  await expect(page.locator('#metaL')).toContainText('0 of 1')
  // Dana uses her one Q1 square from another phone; this page has not polled yet.
  expect((await asPlayer(request, s.players.dana, 'claim', { quarter: 'Q1', row: 0, col: 0 })).ok()).toBe(true)
  await claimViaUi(page, 9, 9)
  await expect(page.locator('#toast')).toContainText(/limit|all 1/i)
  await expect(cell(page, 0, 0)).toHaveClass(/\bmine\b/)
  await expect(cell(page, 9, 9)).toHaveClass(/\bopen\b/)
})

test('trivia answers autosave (multiple choice, over/under and the numeric tie-break)', async ({ page, request }) => {
  const s = await reset(request)
  await page.goto(`/p/${s.players.dana}`)
  await page.getByRole('tab', { name: 'Trivia' }).click()
  const cards = page.locator('#qs .q')
  await expect(cards).toHaveCount(21)
  await expect(page.locator('#chip')).toContainText('0 of 20 answered')
  await expect(page.locator('#saved')).toContainText('until the admin locks the game, before kickoff')
  await expect(page.locator('body')).not.toContainText(/auto-lock/i)

  const first = cards.nth(0)
  await first.locator('button.o').first().click()
  await expect(first.locator('button.o').first()).toHaveClass(/\bsel\b/)
  await expect(first).toContainText('Saved')

  const tie = page.locator('#qs .q.tb')
  await tie.locator('input').fill('51')
  await tie.locator('input').blur()
  await expect(tie).toContainText('Saved')
  await tie.getByRole('button', { name: 'Increase' }).click()
  await expect(tie.locator('input')).toHaveValue('52')
  await expect(tie.locator('.chip')).toHaveText('\u2713 Saved')

  await page.reload()
  await page.getByRole('tab', { name: 'Trivia' }).click()
  await expect(page.locator('#qs .q').nth(0).locator('button.o').first()).toHaveClass(/\bsel\b/)
  await expect(page.locator('#qs .q.tb input')).toHaveValue('52')
  await expect(page.locator('#chip')).toContainText('1 of 20 answered')
})

test('after the admin locks: Game locked banner with time, no tapping, numbers shown, everyone\'s trivia answers', async ({ page, request }) => {
  const s = await reset(request)
  const pause = await freezeClock(page) // polling only runs when the test advances the clock
  await page.goto(`/p/${s.players.dana}`)
  await expect(page.locator('#board [data-cell]')).toHaveCount(100)
  await pause()
  // Marcus answers question 1 from his phone; Dana claims a square.
  const view = await (await request.get('/api/player/view', { headers: { 'x-player-token': s.players.marcus } })).json()
  const q1 = view.trivia.questions[0]
  const value = q1.kind === 'ou' ? 'over' : q1.options[0].key
  expect((await asPlayer(request, s.players.marcus, 'answer', { questionId: q1.id, value })).ok()).toBe(true)
  await claimViaUi(page, 1, 1)
  await expect(cell(page, 1, 1)).toHaveClass(/\bmine\b/)

  await lock(request, s)
  // This page has not polled since the lock: the server answers 423 and the page explains.
  await claimViaUi(page, 3, 3)
  await expect(page.locator('#toast')).toContainText(/locked/i)

  await expect(page.locator('#banner')).toContainText(/Game locked at \d{1,2}:\d{2}/, { timeout: 8000 })
  const heads = await page.locator('#board thead th.num').allTextContents()
  expect(heads.map(Number).sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  const rows = await page.locator('#board tbody th.num').allTextContents()
  expect(rows.map(Number).sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  await expect(cell(page, 3, 3)).toBeDisabled()
  await expect(cell(page, 1, 1)).toBeDisabled()
  await cell(page, 3, 3).click({ force: true })
  await expect(page.getByRole('dialog')).toBeHidden()

  await page.getByRole('tab', { name: 'Trivia' }).click()
  await expect(page.locator('#banner')).toContainText('Game locked')
  const first = page.locator('#qs .q').nth(0)
  await expect(first.locator('.everyone')).toContainText('Marcus Thompson')
  await expect(first.locator('button.o').first()).toBeDisabled()
  await expect(page.locator('#qs .q.tb input')).toBeDisabled()
  await expect(page.locator('#lbd')).toContainText('Leaderboard')
})

test('the trivia sheet switches to locked while the tie-break input has focus (final review T12)', async ({ page, request }) => {
  const s = await reset(request)
  const pause = await freezeClock(page)
  await page.goto(`/p/${s.players.dana}`)
  await expect(page.locator('#board [data-cell]')).toHaveCount(100)
  await pause()
  await page.getByRole('tab', { name: 'Trivia' }).click()
  const input = page.locator('#qs .q.tb input')
  await input.focus()
  await expect(input).toBeFocused()
  await lock(request, s)
  await page.clock.runFor(5000)
  await expect(input).toBeDisabled()
  await expect(page.locator('#chip')).toHaveText('Locked')
  await expect(page.locator('#qs .q').nth(0).locator('.everyone')).toBeVisible()
})

test('winners tab shows each quarter\'s winner and payout, and the winning square glows', async ({ page, request }) => {
  const s = await reset(request, { squaresPerPlayer: 100, trivia: false })
  for (let r = 0; r < 10; r++) for (let c = 0; c < 10; c++) {
    expect((await asPlayer(request, s.players.marcus, 'claim', { quarter: 'Q1', row: r, col: c })).ok()).toBe(true)
  }
  await lock(request, s)
  await admin(request, 'PUT', `/api/admin/seasons/${s.seasonId}/scores/Q1`, { a: 7, b: 3 })
  await page.goto(`/p/${s.players.dana}`)
  await expect(page.locator('#board .c.win')).toHaveCount(1)
  await expect(page.locator('#board .c.win')).toContainText('MT')
  await expect(page.locator('header .pts')).toContainText('7')
  await page.getByRole('tab', { name: 'Winners' }).click()
  const q1 = page.locator('#winlist .win-row').first()
  await expect(q1).toContainText('Q1')
  await expect(q1).toContainText('Marcus Thompson')
  await expect(q1).toContainText('$10')
  await expect(page.locator('#winlist .win-row').nth(1)).toContainText('Q2')
})

test('polling runs every 5 s and pauses while the page is hidden', async ({ page, request }) => {
  const s = await reset(request)
  const pause = await freezeClock(page)
  let views = 0
  page.on('request', (r) => { if (r.url().endsWith('/api/player/view')) views++ })
  await page.goto(`/p/${s.players.dana}`)
  await expect(page.locator('#board [data-cell]')).toHaveCount(100)
  await pause()
  await expect.poll(() => views).toBe(1)
  await page.clock.runFor(5000)
  await expect.poll(() => views).toBe(2)

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.clock.runFor(20000)
  await page.waitForTimeout(300)
  expect(views).toBe(2)

  expect((await asPlayer(request, s.players.kim, 'claim', { quarter: 'Q1', row: 7, col: 7 })).ok()).toBe(true)
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(cell(page, 7, 7)).toHaveText('KP') // refreshed straight away on return
  expect(views).toBe(3)
})

test('a rate-limit 403 while the board is showing keeps the board and shows a toast (final review I2)', async ({ page, request }) => {
  const s = await reset(request)
  const pause = await freezeClock(page)
  await page.goto(`/p/${s.players.dana}`)
  await expect(page.locator('#board [data-cell]')).toHaveCount(100)
  await pause()
  await page.route('**/api/player/view', (route) =>
    route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'FORBIDDEN', message: 'Too many attempts' }) }))
  await page.clock.runFor(5000)
  await expect(page.locator('#toast')).toContainText(/too many attempts/i)
  await expect(page.locator('#app')).toBeVisible()
  await expect(page.locator('#gate')).toBeHidden()
  await expect(page.locator('#board [data-cell]')).toHaveCount(100)
})

test('player names are rendered as text, never as HTML', async ({ page, request }) => {
  const s = await reset(request)
  const evil = await admin(request, 'POST', `/api/admin/seasons/${s.seasonId}/players`, { name: '<i>Bo</i> <b>X' })
  expect((await asPlayer(request, evil.token, 'claim', { quarter: 'Q1', row: 6, col: 6 })).ok()).toBe(true)
  await page.goto(`/p/${s.players.dana}`)
  await expect(cell(page, 6, 6)).toHaveAttribute('title', '<i>Bo</i> <b>X')
  await expect(page.locator('#board i, #board b, [data-testid=me] i')).toHaveCount(0)
  await page.goto(`/p/${evil.token}`)
  await expect(page.getByTestId('me')).toContainText('<i>Bo</i> <b>X')
  await expect(page.locator('[data-testid=me] i')).toHaveCount(0)
})

test('race: a stale poll in flight during a claim neither hides the claim nor the TAKEN refresh', async ({ page, request }) => {
  const s = await reset(request)
  const pause = await freezeClock(page)
  const hold = await holdNextView(page)
  await page.goto(`/p/${s.players.dana}`)
  await expect(page.locator('#board [data-cell]')).toHaveCount(100)
  await pause()

  // 1. Successful claim while a pre-claim poll is still in flight.
  let fetched = hold.arm()
  await page.clock.runFor(5000) // poll starts; the server answers with the board before the claim
  await fetched
  const claimed = page.waitForResponse('**/api/player/claim')
  await claimViaUi(page, 4, 4)
  expect((await claimed).status()).toBe(200)
  hold.release() // the stale poll lands after the claim
  await expect(cell(page, 4, 4)).toHaveClass(/\bmine\b/)
  await expect(page.locator('#metaL')).toContainText('1 of 5')
  await page.waitForTimeout(500)
  await expect(cell(page, 4, 4)).toHaveClass(/\bmine\b/) // still mine: the stale view was discarded

  // 2. TAKEN while a stale poll is in flight: the refresh is queued, not dropped.
  fetched = hold.arm()
  await page.clock.runFor(5000)
  await fetched
  expect((await asPlayer(request, s.players.marcus, 'claim', { quarter: 'Q1', row: 5, col: 5 })).ok()).toBe(true)
  const refused = page.waitForResponse('**/api/player/claim')
  await claimViaUi(page, 5, 5)
  expect((await refused).status()).toBe(409)
  await page.waitForTimeout(200)
  hold.release()
  await expect(page.locator('#toast')).toContainText('Marcus')
  await expect(cell(page, 5, 5)).toHaveText('MT')
  await expect(cell(page, 4, 4)).toHaveClass(/\bmine\b/)
})

test('race: a stale poll landing during a trivia save does not revert the answer', async ({ page, request }) => {
  const s = await reset(request)
  const pause = await freezeClock(page)
  const hold = await holdNextView(page)
  await page.goto(`/p/${s.players.dana}`)
  await expect(page.locator('#board [data-cell]')).toHaveCount(100)
  await pause()
  await page.getByRole('tab', { name: 'Trivia' }).click()
  const q1 = page.locator('#qs .q').nth(0).locator('button.o')
  await q1.nth(0).click()
  await expect(page.locator('#qs .q').nth(0)).toContainText('Saved')

  const fetched = hold.arm()
  await page.clock.runFor(5000) // poll fetched while option 1 is still the saved answer
  await fetched
  const saved = page.waitForResponse('**/api/player/answer')
  await q1.nth(1).click()
  expect((await saved).status()).toBe(200)
  hold.release()
  await page.waitForTimeout(500)
  await expect(q1.nth(1)).toHaveClass(/\bsel\b/)
  await expect(q1.nth(0)).not.toHaveClass(/\bsel\b/)

  // Answering another question must not resurrect the old answer on question 1.
  await page.locator('#qs .q').nth(1).locator('button.o').first().click()
  await expect(page.locator('#qs .q').nth(1)).toContainText('Saved')
  await expect(q1.nth(1)).toHaveClass(/\bsel\b/)
  await expect(q1.nth(0)).not.toHaveClass(/\bsel\b/)

  await page.reload()
  await page.getByRole('tab', { name: 'Trivia' }).click()
  await expect(page.locator('#qs .q').nth(0).locator('button.o').nth(1)).toHaveClass(/\bsel\b/)
})

test('/p/garbage says you are not on the list', async ({ page }) => {
  await page.goto('/p/garbage')
  await expect(page.locator('body')).toContainText(/not on the list/i)
  await expect(page.locator('#board [data-cell]')).toHaveCount(0)
})

test('header and board label text meets WCAG AA contrast for the seeded teams', async ({ page, request }) => {
  const s = await reset(request)
  await page.goto(`/p/${s.players.dana}`)
  await expect(page.locator('#board [data-cell]')).toHaveCount(100)
  const pairs = await page.evaluate(() => {
    const bgOf = (el: Element | null): string => {
      while (el) {
        const c = getComputedStyle(el).backgroundColor
        if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c
        el = el.parentElement
      }
      return 'rgb(255, 255, 255)'
    }
    const sel = ['header .tm.a .name', 'header .tm.b .name', '#board thead th.num', '#board tbody th.num', '.axis .ta', '.axis .tb', '.tabs [role=tab]']
    return sel.map((s) => { const el = document.querySelector(s)!; return { s, fg: getComputedStyle(el).color, bg: bgOf(el) } })
  })
  const lum = (c: string) => {
    const [r, g, b] = c.match(/[\d.]+/g)!.slice(0, 3).map((v) => {
      const x = Number(v) / 255
      return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  for (const p of pairs) {
    const [a, b] = [lum(p.fg), lum(p.bg)]
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
    expect(ratio, `${p.s}: ${p.fg} on ${p.bg}`).toBeGreaterThanOrEqual(4.5)
  }
})
