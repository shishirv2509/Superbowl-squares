// Admin page (/admin): a five-step checklist (spec §15a). Plain ES module, no framework, no build step.
// All data is rendered with textContent / setAttribute (via h()), never innerHTML. The admin session is an
// HttpOnly cookie this script never sees; player links and tokens appear only on this page.
import { ApiError, request } from './api.js'
import { applyTheme, contrast, deltaE, safeTheme } from './theme.js'
import qrcode from '../vendor/qrcode.js'

const POLL_MS = 5000
const QUARTERS = ['Q1', 'Q2', 'Q3', 'FINAL']
const QNAME = { Q1: 'Q1', Q2: 'Q2', Q3: 'Q3', FINAL: 'Final', TRIVIA: 'Trivia' }
const QLONG = { Q1: 'Q1', Q2: 'Q2 (halftime)', Q3: 'Q3', FINAL: 'Final' }
const PAYS = [['Q1', 'Q1'], ['Q2', 'Q2'], ['Q3', 'Q3'], ['FINAL', 'Final'], ['TRIVIA', 'Trivia']]

const $ = (id) => document.getElementById(id)
const state = {
  seasons: [], seasonId: null, view: null, raw: '', gen: 0, writes: 0,
  teams: null, teamsError: false, creating: false,
  setup: null, setupDirty: false, setupKey: '',
  selected: null, copied: false, playerError: '', adding: '',
  drafts: new Map(), notes: new Map(), score: null,
  showQs: false, swapPos: null, swap: null, toastTimer: 0,
}

// ---------- tiny DOM helper (same contract as player.js) ----------
function h(tag, props, ...kids) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue
    if (k === 'class') el.className = v
    else if (k === 'text') el.textContent = v
    else if (k === 'value') el.value = v
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'disabled') el.disabled = true
    else el.setAttribute(k, v === true ? '' : String(v))
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid))
  return el
}
const fill = (el, ...kids) => { el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false)) }
const SVG = 'http://www.w3.org/2000/svg'
function s(tag, attrs, ...kids) {
  const el = document.createElementNS(SVG, tag)
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, String(v))
  el.append(...kids)
  return el
}

/** Re-render without losing the focused field or its caret (polls re-render while the admin types). */
function keepFocus(fn) {
  const a = document.activeElement
  const k = a?.dataset?.k
  let start = null, end = null
  try { start = a.selectionStart; end = a.selectionEnd } catch { /* not a text field */ }
  fn()
  if (!k) return
  const n = document.querySelector(`[data-k="${CSS.escape(k)}"]`)
  if (n && n !== document.activeElement) {
    n.focus({ preventScroll: true })
    try { if (start != null) n.setSelectionRange(start, end) } catch { /* not a text field */ }
  }
}

// ---------- formatting ----------
const money = (cents) => '$' + (cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2))
const when = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
const toLocalInput = (iso) => { const d = new Date(iso); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16) }
const dollars = (cents) => (cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2))
const toCents = (v) => { const n = Number(String(v).trim() || '0'); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : NaN }
// Mirrors AUTO_LOCK_LEAD_MINUTES in netlify/lib/lock.ts.
const AUTO_LOCK_LEAD_MINUTES = 30
const autoLockAt = (iso) => new Date(new Date(iso).getTime() - AUTO_LOCK_LEAD_MINUTES * 60000).toISOString()
function until(iso, passed = 'kickoff has passed') {
  const ms = new Date(iso).getTime() - Date.now()
  if (ms <= 0) return passed
  const m = Math.round(ms / 60000), d = Math.floor(m / 1440), hh = Math.floor((m % 1440) / 60), mm = m % 60
  return 'in ' + (d ? `${d} d ` : '') + (d || hh ? `${hh} h ` : '') + `${mm} min`
}
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`

// ---------- team badges ----------
function badge(team, side, size) {
  const mono = () => h('div', { class: `logo mono ${side}`, style: `width:${size}px;height:${size}px;font-size:${Math.round(size * (team.abbr.length > 2 ? 0.31 : 0.36))}px`, role: 'img', 'aria-label': team.name, text: team.abbr })
  if (!team.logoUrl) return mono()
  const img = h('img', { class: 'logo', src: team.logoUrl, alt: team.name, width: size, height: size, decoding: 'async', referrerpolicy: 'no-referrer' })
  img.addEventListener('error', () => img.replaceWith(mono()), { once: true })
  return img
}

// ---------- QR (vendored qrcode-generator; drawn as SVG via DOM, no markup strings) ----------
function qrSvg(text, size) {
  const q = qrcode(0, 'M')
  q.addData(text)
  q.make()
  const n = q.getModuleCount(), quiet = 4, total = n + quiet * 2
  let d = ''
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c + quiet} ${r + quiet}h1v1h-1z`
  return s('svg', { class: 'qr-code', width: size, height: size, viewBox: `0 0 ${total} ${total}`, 'shape-rendering': 'crispEdges', role: 'img', 'aria-label': 'QR code for the personal link', 'data-text': text },
    s('rect', { width: total, height: total, fill: '#fff' }), s('path', { d, fill: '#0f172a' }))
}
const QR_ICON = () => s('svg', { width: 30, height: 30, viewBox: '0 0 10 10', 'aria-hidden': 'true' },
  s('path', { d: 'M0 0h4v4H0zM6 0h4v4H6zM0 6h4v4H0z', fill: '#0f172a' }), s('path', { d: 'M1 1h2v2H1zM7 1h2v2H7zM1 7h2v2H1z', fill: '#fff' }),
  s('path', { d: 'M5 5h2v1H5zM7 7h3v1H7zM5 8h2v2H5z', fill: '#0f172a' }))

// ---------- toast & sheet ----------
function toast(msg, kind = 'error') {
  const t = $('toast')
  t.textContent = msg
  t.className = 'toast' + (kind === 'info' ? ' info' : '')
  // Errors interrupt (alert); confirmations wait their turn (status).
  t.setAttribute('role', kind === 'info' ? 'status' : 'alert')
  t.setAttribute('aria-live', kind === 'info' ? 'polite' : 'assertive')
  t.hidden = false
  clearTimeout(state.toastTimer)
  state.toastTimer = setTimeout(() => { t.hidden = true }, 6000)
}
let sheetAction = null
let sheetReturnFocus = null
function openSheet({ title, body, ok, danger, action }) {
  sheetReturnFocus = document.activeElement
  $('sheet-title').textContent = title
  fill($('sheet-body'), body)
  const btn = $('sheet-ok')
  btn.textContent = ok
  btn.className = 'btn-p' + (danger ? ' danger' : '')
  btn.disabled = false
  sheetAction = action
  btn.dataset.lockSheet = ''
  $('sheet').hidden = false
  // Never start on the (often destructive) confirm button: a stray Enter must not confirm.
  $('sheet-cancel').focus()
}
function closeSheet() {
  $('sheet').hidden = true
  sheetAction = null
  const back = sheetReturnFocus
  sheetReturnFocus = null
  if (back && back.isConnected && typeof back.focus === 'function') back.focus()
}
$('sheet-cancel').addEventListener('click', closeSheet)
$('sheet-bg').addEventListener('click', closeSheet)
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('sheet').hidden) closeSheet() })
$('sheet-ok').addEventListener('click', async () => {
  if (!sheetAction) return
  const btn = $('sheet-ok')
  btn.disabled = true
  try { if ((await sheetAction()) !== false) closeSheet() } finally { btn.disabled = false }
})

// ---------- API ----------
// token: '' keeps any player token stored on this phone out of admin requests.
const api = (path, opts = {}) => request(path, { ...opts, token: '' })
const base = () => `/api/admin/seasons/${state.seasonId}`

function showLogin(message) {
  stopPolling()
  closeSheet()
  $('app').hidden = true
  $('gate').hidden = true
  $('login').hidden = false
  const err = $('login-error')
  err.hidden = !message
  err.textContent = message || ''
  $('password').value = ''
  $('password').focus()
}

function handleError(err, fallback = 'Something went wrong') {
  if (err instanceof ApiError && err.status === 403) { showLogin('Your session has ended. Log in again.'); return }
  toast(err instanceof ApiError && err.message ? err.message : fallback)
}

// Writes bump `gen` when they start and finish; a poll that started before the latest bump, or that
// lands while a write is in flight, may predate the write, so it is dropped and re-fetched instead of
// rendered (the Task 12 lesson). Refresh requests made while one runs are queued, not lost.
async function write(fn) {
  state.writes++; state.gen++
  try { return await fn() } finally { state.writes--; state.gen++ }
}
/** Run an admin write, report errors, then refresh. Returns the write's result, or undefined on error. */
async function act(fn, { onError } = {}) {
  let out
  try { out = await write(fn) } catch (err) {
    if (onError && !(err instanceof ApiError && err.status === 403)) onError(err)
    else handleError(err)
    await refresh()
    return undefined
  }
  await refresh()
  return out ?? true
}

let refreshing = null
let again = false
function refresh() {
  if (refreshing) { again = true; return refreshing }
  refreshing = (async () => {
    try { do { again = false; await fetchView() } while (again) } finally { refreshing = null }
  })()
  return refreshing
}

async function fetchView() {
  const gen = state.gen
  try {
    const seasons = await api('/api/admin/seasons')
    if (state.writes > 0) return
    if (gen !== state.gen) { again = true; return }
    state.seasons = seasons
    if (!seasons.length) state.creating = true
    if (state.seasonId == null || !seasons.some((x) => x.id === state.seasonId)) state.seasonId = seasons[0]?.id ?? null
    if (state.seasonId == null) { state.view = null; state.raw = ''; render(); return }
    const view = await api(base())
    if (state.writes > 0) return
    if (gen !== state.gen) { again = true; return }
    const raw = JSON.stringify(view)
    if (raw !== state.raw) { state.raw = raw; state.view = view; render() } else renderSeasonBar()
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) showLogin(state.view ? 'Your session has ended. Log in again.' : '')
    else if (err instanceof ApiError && err.status === 404) { state.seasonId = null; again = true }
    else if (!state.view && $('app').hidden) fill($('gate'), h('div', { class: 'big', 'aria-hidden': 'true', text: '\u{1F4F6}' }), h('h1', { text: "Can't reach the game" }), h('p', { text: 'Check your connection. Retrying automatically...' }))
    else if (!state.view) toast("Can't reach the server. Retrying...")
  }
}

let timer = 0
function startPolling() { if (!timer) timer = setInterval(() => { if (!document.hidden) refresh() }, POLL_MS) }
function stopPolling() { clearInterval(timer); timer = 0 }
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopPolling()
  else if (!$('app').hidden) { refresh(); startPolling() }
})

async function loadTeams() {
  if (state.teams || state.teamsError) return
  try { state.teams = await api('/api/admin/teams') } catch (err) {
    if (err instanceof ApiError && err.status === 403) return
    state.teamsError = true
  }
  // The form reads from the draft, so rebuilding keeps anything typed; it only swaps in the team list.
  if (state.setup && $('step-setup').querySelector('.sec').firstChild) rebuildSetup()
  else renderSetup()
}

// ---------- login / logout / season switch ----------
$('login').addEventListener('submit', async (e) => {
  e.preventDefault()
  const btn = $('login-btn')
  btn.disabled = true
  try {
    await api('/api/admin/login', { method: 'POST', body: { password: $('password').value } })
    $('password').value = ''
    $('login').hidden = true
    await start()
  } catch (err) {
    const err2 = $('login-error')
    err2.hidden = false
    err2.textContent = err instanceof ApiError && err.status === 403
      ? (err.message === 'Too many attempts' ? 'Too many attempts. Wait 10 minutes and try again.' : 'Wrong password')
      : "Can't reach the server. Try again."
  } finally { btn.disabled = false }
})

$('logout').addEventListener('click', async () => {
  try { await api('/api/admin/logout', { method: 'POST', body: {} }) } catch { /* the cookie is cleared server-side; show login anyway */ }
  Object.assign(state, { view: null, raw: '', seasons: [], selected: null, setupDirty: false, setupKey: '', creating: false })
  showLogin('')
})

function seasonFromHash() {
  const m = location.hash.match(/season=(\d+)/)
  return m ? Number(m[1]) : null
}
function switchSeason(id) {
  Object.assign(state, {
    seasonId: id, view: null, raw: '', creating: false, setupDirty: false, setupKey: '', selected: null,
    playerError: '', score: null, swapPos: null, swap: null,
  })
  state.drafts.clear(); state.notes.clear()
  history.replaceState(null, '', id ? `#season=${id}` : location.pathname)
  state.gen++
  refresh()
}
$('season-select').addEventListener('change', (e) => switchSeason(Number(e.target.value)))
$('new-season').addEventListener('click', () => {
  state.creating = true
  state.setupDirty = false
  state.setup = newDraft()
  state.setupKey = ''
  render()
  $('step-setup').scrollIntoView({ block: 'start' })
})

async function start() {
  // Keep the loading gate up until the first view has rendered (no empty checklist flash).
  $('gate').hidden = false
  $('app').hidden = true
  state.seasonId = seasonFromHash()
  await refresh()
  if ($('login').hidden) { startPolling(); loadTeams() }
}

// ---------- render ----------
function render() {
  const v = state.view
  if (v) applyTheme(v.season)
  keepFocus(() => {
    renderSeasonBar()
    renderWarnings()
    renderSetup()
    renderPlayers()
    renderQuestions()
    renderLock()
    renderResults()
    renderAudit()
    renderProgress()
  })
  if ($('app').hidden && $('login').hidden) { $('gate').hidden = true; $('app').hidden = false }
  if (v?.season.locked && $('sheet-ok').dataset.lockSheet === '1' && !$('sheet').hidden) closeSheet()
}

function renderSeasonBar() {
  const v = state.view
  const sel = $('season-select')
  const opts = state.seasons.map((x) => h('option', { value: x.id, text: x.name + (x.locked ? ' (locked)' : '') }))
  if (state.creating) opts.unshift(h('option', { value: '', text: 'New season (not saved yet)' }))
  fill(sel, opts)
  sel.value = state.creating ? '' : String(state.seasonId ?? '')
  $('season-name').textContent = state.creating ? 'New season' : v ? `${v.season.name} · ${v.season.teams.A.name} vs ${v.season.teams.B.name}` : ''
  document.title = v && !state.creating ? `${v.season.name} - Admin` : 'Squares - Admin'
}

function renderWarnings() {
  const v = state.view
  const boxes = []
  if (v && !state.creating) {
    for (const w of v.warnings) boxes.push(h('div', { class: 'box warn' }, h('b', { text: 'Heads up: ' }), w))
    if (!v.payouts.addsUp) {
      boxes.push(h('div', { class: 'box warn' }, `Pot ${money(v.payouts.pot)} but payouts total ${money(v.payouts.payoutTotal)}: they do not add up.`))
    }
  }
  fill($('warnings'), boxes)
}

function setStep(id, { chip = '', chipClass = '', done = false, now = false }) {
  const el = $(`step-${id}`)
  el.classList.toggle('done', done)
  el.classList.toggle('now', now)
  const c = el.querySelector('h2 .chip')
  c.textContent = chip
  c.className = 'chip' + (chipClass ? ` ${chipClass}` : '')
  el.querySelector('h2 .no').textContent = done ? '✓' : String(['setup', 'players', 'questions', 'lock', 'results'].indexOf(id) + 1)
}

function renderProgress() {
  const steps = ['setup', 'players', 'questions', 'lock', 'results']
  const marks = [...$('ov').children]
  steps.forEach((id, i) => {
    const el = $(`step-${id}`)
    marks[i].className = el.classList.contains('done') ? 'd' : el.classList.contains('now') ? 'n' : ''
  })
}

// ---------- 1. setup ----------
function teamFromList(key) {
  const t = state.teams?.find((x) => x.key === key)
  return t ? { key: t.key, name: t.name, abbr: t.abbr, color: t.color, color2: t.color2, logoKey: null, logoUrl: null, fetchLogo: t.logoUrl } : null
}
function draftFromView(v) {
  const x = v.season
  const team = (t, pub) => ({ ...t, logoUrl: pub.logoUrl, fetchLogo: t.logoKey ? null : (state.teams?.find((x) => x.key === t.key)?.logoUrl ?? null) })
  return {
    name: x.name, A: team(x.teams.A, x.teamA), B: team(x.teams.B, x.teamB), kickoff: toLocalInput(x.kickoffAt),
    cap: x.squaresPerPlayer, buyIn: dollars(x.buyInCents),
    pay: Object.fromEntries(PAYS.map(([k]) => [k, dollars(Number(x.payoutCents[k] ?? 0))])),
  }
}
function newDraft() {
  const v = state.view
  const d = v ? draftFromView(v) : {
    name: '', A: teamFromList('SEA') ?? { key: 'A', name: 'Team A', abbr: 'A', color: '#002244', color2: '#69be28', logoKey: null, logoUrl: null },
    B: teamFromList('KC') ?? { key: 'B', name: 'Team B', abbr: 'B', color: '#e31837', color2: '#ffb81c', logoKey: null, logoUrl: null },
    kickoff: '', cap: 5, buyIn: '20', pay: { Q1: '0', Q2: '0', Q3: '0', FINAL: '0', TRIVIA: '0' },
  }
  d.name = ''
  d.kickoff = ''
  return d
}
const markDirty = () => { state.setupDirty = true }

function renderSetup() {
  const v = state.view
  const sec = $('step-setup').querySelector('.sec')
  if (!v && !state.creating) { fill(sec); setStep('setup', {}); return }
  const key = state.creating ? 'new' : JSON.stringify([v.season, !!state.teams, state.teamsError, teamsFixed()])
  if (!state.setup || (!state.setupDirty && key !== state.setupKey)) {
    state.setup = state.creating ? (state.setup && state.setupKey === 'new' ? state.setup : newDraft()) : draftFromView(v)
    state.setupKey = key
    buildSetup(sec)
  } else if (!sec.firstChild) buildSetup(sec)
  setupDerived()
  const locked = !state.creating && v.season.locked
  setStep('setup', state.creating ? { chip: 'New', chipClass: 'warn', now: true } : { chip: locked ? 'Locked' : 'Done', chipClass: 'ok', done: true })
}

// Drawn questions have the team names baked in, so the server refuses team changes until they are redrawn.
const teamsFixed = () => !state.creating && !!state.view && !state.view.season.locked && state.view.trivia.questions.length > 0

function teamField(side) {
  const d = state.setup
  const t = d[side]
  const locked = !state.creating && state.view.season.locked
  const fixed = locked || teamsFixed()
  const label = side === 'A' ? 'Team A (down the side)' : 'Team B (across the top)'
  let picker
  if (!state.teamsError) {
    const opts = (state.teams ?? []).map((x) => h('option', { value: x.key, text: x.name }))
    if (!(state.teams ?? []).some((x) => x.key === t.key)) opts.unshift(h('option', { value: t.key, text: t.name }))
    picker = h('select', { class: 'in', id: `team-${side}`, 'data-k': `team-${side}`, disabled: fixed, onchange: (e) => {
      const picked = teamFromList(e.target.value)
      if (!picked) return
      const saved = !state.creating && state.view.season.teams[side]
      d[side] = saved && saved.key === picked.key ? { ...draftFromView(state.view)[side] } : picked
      markDirty(); rebuildSetup()
    } }, opts)
    picker.value = t.key
  } else {
    picker = h('input', { class: 'in', id: `team-${side}`, 'data-k': `team-${side}`, value: t.name, maxlength: 40, disabled: fixed, oninput: (e) => { t.name = e.target.value; markDirty(); setupDerived() } })
  }
  const color = (k) => h('div', { class: 'sw' },
    h('input', { type: 'color', value: t[k], 'aria-label': `${side === 'A' ? 'Team A' : 'Team B'} ${k === 'color' ? 'main' : 'second'} colour`, 'data-k': `${side}-${k}`, disabled: locked,
      onchange: (e) => { t[k] = e.target.value.toLowerCase(); markDirty(); rebuildSetup() } }),
    h('span', { text: t[k].toUpperCase() }))
  return h('div', { class: 'f' },
    h('label', { for: `team-${side}`, text: label }), picker,
    !state.teamsError ? null : h('input', { class: 'in', 'aria-label': `${label} abbreviation`, placeholder: 'Abbreviation, e.g. SEA', value: t.abbr, maxlength: 5, 'data-k': `abbr-${side}`, disabled: fixed,
      oninput: (e) => { t.abbr = e.target.value.toUpperCase(); t.key = t.abbr; markDirty() } }),
    h('div', { class: 'row' }, color('color'), color('color2')),
    h('div', { class: 'pv', id: `pv-${side}` }))
}

function buildSetup(sec) {
  const d = state.setup
  const locked = !state.creating && state.view.season.locked
  const num = (k, label, value, on) => h('div', { class: 'f' }, h('label', { for: k, text: label }),
    h('input', { class: 'in', id: k, 'data-k': k, inputmode: 'decimal', value, disabled: locked, oninput: (e) => { on(e.target.value); markDirty(); setupDerived() } }))
  const [first, second] = [d.A, d.B].sort((x, y) => x.key.localeCompare(y.key))
  fill(sec,
    h('div', { class: 'f' }, h('label', { for: 'season-name-in', text: 'Season name' }),
      h('input', { class: 'in', id: 'season-name-in', 'data-k': 'season-name', value: d.name, maxlength: 80, placeholder: 'e.g. 2027 season', disabled: locked,
        oninput: (e) => { d.name = e.target.value; markDirty() } })),
    h('h4', { text: 'Teams and colors' }),
    state.teamsError ? h('div', { class: 'note', text: "Couldn't load the NFL team list. Type the team names and pick colours instead." }) : null,
    teamField('A'), teamField('B'),
    teamsFixed() ? h('div', { class: 'note', id: 'teams-fixed', text: "Teams can't change after questions are drawn, because the questions name them. Colors can still change. To play with different teams, start a new season." }) : null,
    h('div', { id: 'distinct' }),
    h('div', { class: 'note', text: 'Logos are copied from ESPN to this site when you save, so game night does not depend on ESPN. A team without a logo shows a monogram badge.' }),
    h('div', { class: 'seg2', role: 'group', 'aria-label': 'Which team goes across the top' },
      [first, second].map((t) => h('button', { type: 'button', class: t === d.B ? 'on' : '', 'aria-pressed': String(t === d.B), disabled: locked || teamsFixed(), text: `${t.name} across`,
        onclick: () => { if (t !== d.B) { [d.A, d.B] = [d.B, d.A]; markDirty(); rebuildSetup() } } }))),
    h('h4', { text: 'Kickoff and cap' }),
    h('div', { class: 'f' }, h('label', { for: 'kickoff', text: 'Kickoff (your timezone)' }),
      h('input', { class: 'in', id: 'kickoff', type: 'datetime-local', 'data-k': 'kickoff', value: d.kickoff, disabled: locked, oninput: (e) => { d.kickoff = e.target.value; markDirty() } })),
    state.creating ? null : h('div', { class: 'kv' }, h('span', { text: 'Auto-lock 30 min before kickoff' }), h('b', { text: state.view.season.autolockEnabled ? 'On' : 'Off' })),
    h('div', { class: 'f' }, h('span', { text: 'Squares per player, per quarter' }),
      h('div', { class: 'stp' },
        h('button', { type: 'button', 'aria-label': 'Fewer squares per player', 'data-k': 'cap-minus', disabled: locked, text: '−', onclick: () => { if (d.cap > 1) { d.cap--; markDirty(); setupDerived() } } }),
        h('b', { id: 'cap', text: d.cap }),
        h('button', { type: 'button', 'aria-label': 'More squares per player', 'data-k': 'cap-plus', disabled: locked, text: '+', onclick: () => { if (d.cap < 100) { d.cap++; markDirty(); setupDerived() } } }))),
    h('div', { id: 'headsup' }),
    h('h4', { text: 'Money (display only, in $)' }),
    num('buyin', 'Buy-in per player', d.buyIn, (x) => { d.buyIn = x }),
    h('div', { class: 'row' }, PAYS.slice(0, 3).map(([k, l]) => num(`pay-${k}`, `${l} payout`, d.pay[k], (x) => { d.pay[k] = x }))),
    h('div', { class: 'row' }, PAYS.slice(3).map(([k, l]) => num(`pay-${k}`, `${l} payout`, d.pay[k], (x) => { d.pay[k] = x }))),
    h('div', { id: 'pot' }),
    h('div', { class: 'box bad', id: 'setup-error', role: 'alert', hidden: true }),
    h('div', { class: 'row', style: 'margin-top:10px' },
      state.creating && state.view ? h('button', { type: 'button', class: 'btn sec2', text: `Copy players from ${state.view.season.name}`, onclick: copySeason }) : null,
      h('button', { type: 'button', class: 'btn', id: 'save-setup', 'data-k': 'save-setup', disabled: locked, text: 'Save setup', onclick: saveSetup })),
    state.creating && state.view ? h('button', { type: 'button', class: 'btn sec2', style: 'margin-top:8px', text: 'Cancel new season', onclick: () => switchSeason(state.seasonId) }) : null,
    locked ? h('div', { class: 'note', text: 'The game is locked: setup can no longer change.' }) : null,
  )
}
function rebuildSetup() { keepFocus(() => { buildSetup($('step-setup').querySelector('.sec')); setupDerived() }) }

function setupDerived() {
  const d = state.setup
  if (!d || !$('headsup')) return
  const theme = safeTheme(d.A, d.B)
  for (const side of ['A', 'B']) {
    const t = d[side], th = theme[side.toLowerCase()], pv = $(`pv-${side}`)
    if (!pv) continue
    pv.style.background = th.bg
    pv.style.color = th.text
    const r = contrast(th.bg, th.text)
    fill(pv, badge({ name: t.name, abbr: t.abbr || '?', logoUrl: t.logoUrl }, side.toLowerCase(), 34), t.name,
      h('small', { text: `text ${r.toFixed(1)}:1 · ${r >= 4.5 ? 'AA pass' : 'below AA'}` }))
  }
  // badges use the page theme variables; give the preview its own
  for (const side of ['a', 'b']) {
    const el = document.querySelector(`#pv-${side.toUpperCase()} .mono`)
    if (el) { el.style.background = theme[side].bg; el.style.color = theme[side].text; el.style.boxShadow = `inset 0 0 0 2px ${theme[side].bg},inset 0 0 0 5px ${theme[side].accent}` }
  }
  const diff = Math.round(deltaE(d.A.color, d.B.color))
  fill($('distinct'), diff >= 20
    ? h('div', { class: 'box ok', text: `Colors are distinct (difference ${diff}, needs 20+), so each team keeps its own color on its own axis. If two teams were near-identical, Team B would switch to a neutral gray automatically.` })
    : h('div', { class: 'box warn', text: `Colors are too close (difference ${diff}, needs 20+), so Team B will show in a neutral gray to keep the board readable.` }))
  $('cap').textContent = d.cap
  const n = state.creating ? 0 : state.view.players.length
  const total = n * d.cap
  fill($('headsup'), state.creating ? null
    : total === 100 ? h('div', { class: 'box ok', text: `${n} players x ${d.cap} = 100 squares per board. Every board fills exactly.` })
    : h('div', { class: 'box warn' }, h('b', { text: 'Heads up: ' }), `${n} players x ${d.cap} = ${total} squares per board. `,
      total < 100 ? `${100 - total} squares will stay empty on each quarter.` : `That is ${total - 100} more than a board holds, so not everyone can fill their quota.`))
  const buy = toCents(d.buyIn)
  const pays = PAYS.map(([k]) => toCents(d.pay[k]))
  if ([buy, ...pays].some(Number.isNaN)) fill($('pot'), h('div', { class: 'box bad', text: 'Money amounts must be numbers of dollars, like 20 or 12.50.' }))
  else {
    const pot = buy * n, payTotal = pays.reduce((a, b) => a + b, 0)
    fill($('pot'), state.creating ? h('div', { class: 'note', text: `Payouts total ${money(payTotal)}.` })
      : pot === payTotal ? h('div', { class: 'box ok', text: `Pot ${money(pot)} = payouts ${money(payTotal)}. Adds up.` })
      : h('div', { class: 'box warn', text: `Pot ${money(pot)} (${n} x ${money(buy)}) but payouts total ${money(payTotal)}.` }))
  }
}

function setupPayload() {
  const d = state.setup
  const err = (m) => { throw new Error(m) }
  if (!d.name.trim()) err('Give the season a name.')
  if (!d.kickoff) err('Set the kickoff time.')
  const kickoff = new Date(d.kickoff)
  if (Number.isNaN(kickoff.getTime())) err('Kickoff time is not valid.')
  const buy = toCents(d.buyIn)
  const payoutCents = Object.fromEntries(PAYS.map(([k]) => [k, toCents(d.pay[k])]))
  if ([buy, ...Object.values(payoutCents)].some(Number.isNaN)) err('Money amounts must be numbers of dollars.')
  for (const side of ['A', 'B']) if (!/^[A-Z0-9]{1,5}$/.test(d[side].key)) err(`Team ${side} needs a 1-5 letter abbreviation.`)
  if (d.A.key === d.B.key) err('Pick two different teams.')
  const team = (t) => ({ key: t.key, name: t.name.trim(), abbr: t.abbr, color: t.color, color2: t.color2, logoKey: t.logoKey ?? null })
  return { name: d.name.trim(), teamA: team(d.A), teamB: team(d.B), kickoffAt: kickoff.toISOString(), squaresPerPlayer: d.cap, buyInCents: buy, payoutCents }
}

function setupError(msg) {
  const el = $('setup-error')
  if (!el) return toast(msg)
  el.hidden = !msg
  el.textContent = msg || ''
}

async function saveSetup() {
  let body
  try { body = setupPayload() } catch (e) { setupError(e.message); return }
  setupError('')
  const d = state.setup
  const logos = ['A', 'B'].filter((side) => d[side].fetchLogo && !d[side].logoKey).map((side) => [side, d[side].fetchLogo])
  const ok = await act(async () => {
    if (state.creating) {
      const r = await api('/api/admin/seasons', { method: 'POST', body: { ...body, autolockEnabled: true } })
      state.seasonId = r.id
      state.creating = false
      history.replaceState(null, '', `#season=${r.id}`)
    } else {
      await api(base(), { method: 'PATCH', body })
    }
    state.setupDirty = false
    state.setupKey = ''
    for (const [side, url] of logos) {
      try { await api(`${base()}/teams/${side}/logo`, { method: 'POST', body: { url } }) } catch { toast(`Saved, but the Team ${side} logo could not be fetched; it shows a monogram.`, 'info') }
    }
  }, { onError: (e) => setupError(e.message) })
  if (ok) toast('Setup saved', 'info')
}

async function copySeason() {
  const name = state.setup.name.trim()
  if (!name) { setupError('Give the new season a name first.'); return }
  const from = state.seasonId
  await act(async () => {
    const r = await api(`/api/admin/seasons/${from}/copy`, { method: 'POST', body: { name } })
    state.seasonId = r.id
    state.creating = false
    state.setupDirty = false
    state.setupKey = ''
    history.replaceState(null, '', `#season=${r.id}`)
  }, { onError: (e) => setupError(e.message) })
}

// ---------- 2. players ----------
function playerLink(p) { return `${location.origin}${p.link}` }

function renderPlayers() {
  const v = state.view
  const sec = $('step-players').querySelector('.sec')
  if (!v || state.creating) { fill(sec, h('p', { class: 'note', text: 'Save the setup first.' })); setStep('players', {}); return }
  const locked = v.season.locked
  const cap = v.season.squaresPerPlayer
  const paid = v.players.filter((p) => p.paid).length
  if (state.selected != null && !v.players.some((p) => p.id === state.selected)) state.selected = null
  const sel = v.players.find((p) => p.id === state.selected)
  const counts = (p) => {
    const c = QUARTERS.map((q) => p.squareCounts[q])
    return c.every((x) => x === c[0]) ? `${c[0]}/${cap} per quarter` : QUARTERS.map((q) => `${QNAME[q]} ${p.squareCounts[q]}`).join(', ') + ` of ${cap}`
  }
  const add = async (e) => {
    e.preventDefault()
    const name = state.adding.trim()
    if (!name) { state.playerError = 'Type a name first.'; renderPlayers(); return }
    state.playerError = ''
    await act(async () => {
      const r = await api(`${base()}/players`, { method: 'POST', body: { name } })
      state.selected = r.id
      state.adding = ''
      state.copied = false
    }, { onError: (err) => { state.playerError = err.message || 'Could not add the player'; renderPlayers() } })
  }
  fill(sec,
    h('div', { class: 'row', style: 'margin-top:12px' }, h('div', { style: 'font-weight:700', text: `Paid: ${paid} of ${v.players.length}` })),
    h('form', { class: 'row', style: 'margin-top:8px', onsubmit: add },
      h('label', { class: 'sr', for: 'player-name', text: 'Player name' }),
      h('input', { class: 'in', id: 'player-name', 'data-k': 'player-name', maxlength: 20, placeholder: 'Player name', autocomplete: 'off', value: state.adding, disabled: locked,
        oninput: (e) => { state.adding = e.target.value } }),
      h('button', { class: 'btn sm sec2', type: 'submit', style: 'flex:none', text: '+ Add player', 'aria-label': 'Add player', disabled: locked })),
    locked ? h('div', { class: 'note', text: 'The game is locked: players can no longer be added or removed.' }) : null,
    state.playerError ? h('div', { class: 'box bad', role: 'alert', text: state.playerError }) : null,
    h('div', { style: 'margin-top:8px' }, v.players.map((p) => h('div', { class: 'pl' + (p.id === state.selected ? ' selected' : ''), 'data-player-id': p.id },
      h('div', { class: 'nm' }, h('b', { text: p.name }), h('small', {}, counts(p), p.paid ? null : [' · ', h('span', { class: 'unpaid', text: 'unpaid' })])),
      h('button', { class: 'qr', type: 'button', 'aria-label': `Show QR for ${p.name}`, onclick: () => { state.selected = p.id; state.copied = false; renderPlayers(); $('qrcard')?.scrollIntoView({ block: 'nearest' }) } }, QR_ICON()),
      h('button', { class: 'tg', type: 'button', role: 'switch', 'aria-checked': String(p.paid), 'aria-label': `Paid: ${p.name}`,
        onclick: () => act(() => api(`${base()}/players/${p.id}/paid`, { method: 'POST', body: { paid: !p.paid } })) })))),
    v.players.length ? null : h('p', { class: 'note', text: 'No players yet. Add everyone by name; each gets a personal link and QR code.' }),
    sel ? qrCard(sel, locked) : null,
  )
  setStep('players', { chip: `${v.players.length} added`, chipClass: v.players.length ? 'ok' : '', done: v.players.length > 0 })
}

function qrCard(p, locked) {
  const link = playerLink(p)
  const copy = async () => {
    let ok = false
    try { await navigator.clipboard.writeText(link); ok = true } catch {
      const ta = h('textarea', { style: 'position:fixed;opacity:0', readonly: true })
      ta.value = link
      document.body.append(ta)
      ta.select()
      try { ok = document.execCommand('copy') } catch { ok = false }
      ta.remove()
    }
    state.copied = ok ? 'Copied' : 'Copy failed: press and hold the link to copy it'
    renderPlayers()
  }
  return h('div', { id: 'qrcard' },
    h('h4', { text: `Selected: ${p.name}` }),
    h('div', { class: 'qrcard' }, qrSvg(link, 112),
      h('div', { style: 'min-width:0' }, h('b', { text: 'Personal link' }), h('code', { text: link }))),
    h('div', { class: 'row' },
      h('button', { class: 'btn sm sec2', type: 'button', text: 'Copy link', onclick: copy }),
      h('button', { class: 'btn sm sec2', type: 'button', text: 'Re-issue', onclick: () => openSheet({
        title: `Re-issue ${p.name}'s link?`,
        body: h('p', { text: 'The old link and QR code stop working at once. This is logged.' }),
        ok: 'Re-issue link',
        action: async () => { state.copied = false; return (await act(() => api(`${base()}/players/${p.id}/reissue`, { method: 'POST', body: {} }))) !== undefined },
      }) })),
    h('div', { class: 'note', role: 'status', text: state.copied || 'Re-issuing kills the old link and QR.' }),
    locked ? null : h('button', { class: 'btn sm sec2', type: 'button', style: 'margin-top:4px', text: `Remove ${p.name}`, onclick: () => openSheet({
      title: `Remove ${p.name}?`,
      body: h('p', { text: 'Their squares are released and their trivia answers deleted. This is logged.' }),
      ok: 'Remove player', danger: true,
      action: async () => (await act(() => api(`${base()}/players/${p.id}`, { method: 'DELETE', body: {} }))) !== undefined,
    }) }),
  )
}

// ---------- 3. questions ----------
function renderQuestions() {
  const v = state.view
  const sec = $('step-questions').querySelector('.sec')
  if (!v || state.creating) { fill(sec, h('p', { class: 'note', text: 'Save the setup first.' })); setStep('questions', {}); return }
  const locked = v.season.locked
  const qs = v.trivia.questions
  const year = new Date(v.season.kickoffAt).getUTCFullYear()
  const scored = qs.filter((q) => !q.isTiebreak).length
  const drawn = qs.length > 0
  const shown = state.showQs || locked ? qs : qs.slice(0, 3)
  const draw = () => act(() => api(`${base()}/questions/draw`, { method: 'POST', body: {} }))
  fill(sec,
    v.pool.length === 0 ? [
      h('div', { class: 'box warn', text: `There is no question pool for ${year} yet.` }),
      locked ? null : h('button', { class: 'btn', type: 'button', text: `Load the ${year} starter questions`, onclick: () => act(() => api(`${base()}/questions/seed`, { method: 'POST', body: { year } })) }),
    ] : h('div', { class: 'kv' }, h('span', { text: `Drawn from pool of ${v.pool.length}` }), h('b', { text: drawn ? `${scored} questions` : 'not drawn yet' })),
    !locked && v.pool.length && !drawn ? h('button', { class: 'btn', type: 'button', text: 'Draw 20 questions', onclick: draw }) : null,
    !locked && drawn ? h('div', { class: 'row', style: 'margin-top:6px' },
      h('button', { class: 'btn sm sec2', type: 'button', text: state.showQs ? 'Done swapping' : 'Swap a question', onclick: () => { state.showQs = !state.showQs; state.swapPos = null; renderQuestions() } }),
      h('button', { class: 'btn sm sec2', type: 'button', text: 'Redraw', onclick: () => openSheet({
        title: 'Redraw all questions?', body: h('p', { text: 'All 21 questions are replaced with a new random draw, and any answers players gave are lost.' }),
        ok: 'Redraw', danger: true, action: async () => (await draw()) !== undefined,
      }) })) : null,
    drawn ? h('ol', { class: 'qlist' }, shown.map((q) => h('li', {},
      h('b', { text: q.isTiebreak ? 'TB' : `${q.position}.` }), h('span', { text: q.prompt }),
      !locked && state.showQs ? h('button', { class: 'pill', type: 'button', text: 'Swap', 'aria-label': `Swap question ${q.position}`, onclick: () => { state.swapPos = q.position; renderQuestions() } }) : null))) : null,
    drawn && !state.showQs && !locked && qs.length > 3 ? h('div', { class: 'note', text: `Showing 3 of ${qs.length}. Tap "Swap a question" to see all.` }) : null,
    state.swapPos && !locked ? swapPanel(v, qs.find((q) => q.position === state.swapPos)) : null,
    locked ? h('div', { class: 'note', text: 'Questions are final: the game is locked.' }) : null,
  )
  setStep('questions', drawn ? { chip: `${scored} + tie-break`, chipClass: 'ok', done: true } : { chip: 'Not drawn', chipClass: 'warn' })
}

function swapPanel(v, q) {
  if (!q) return null
  const tie = q.isTiebreak
  const pool = v.pool.filter((p) => (p.kind === 'num') === tie)
  // The form lives in state.swap so a poll that re-renders this step never loses what was typed or picked.
  if (!state.swap || state.swap.pos !== q.position) state.swap = { pos: q.position, pool: '', kind: tie ? 'num' : 'mc', prompt: '', extra: '' }
  const f = state.swap
  const keep = (k) => (e) => { f[k] = e.target.value }
  const pick = h('select', { class: 'in', id: 'swap-pool', 'data-k': 'swap-pool', onchange: keep('pool') }, pool.map((p) => h('option', { value: p.id, text: p.prompt })))
  if (f.pool && pool.some((p) => String(p.id) === f.pool)) pick.value = f.pool
  const kind = h('select', { class: 'in', id: 'custom-kind', 'data-k': 'custom-kind', onchange: keep('kind') },
    tie ? h('option', { value: 'num', text: 'Number (tie-break)' }) : [h('option', { value: 'mc', text: 'Multiple choice' }), h('option', { value: 'ou', text: 'Over / under' })])
  kind.value = f.kind
  const prompt = h('input', { class: 'in', id: 'custom-prompt', 'data-k': 'custom-prompt', maxlength: 200, placeholder: 'Question', value: f.prompt, oninput: keep('prompt') })
  const extra = h('textarea', { class: 'in', id: 'custom-extra', 'data-k': 'custom-extra', placeholder: 'Multiple choice: one option per line (2-5).\nOver / under: the line, e.g. 47.5', value: f.extra, oninput: keep('extra') })
  const swap = (source) => act(async () => {
    await api(`${base()}/questions/${q.position}/swap`, { method: 'POST', body: source })
    state.swapPos = null
    state.swap = null
  })
  const custom = () => {
    const k = kind.value
    const c = { kind: k, prompt: prompt.value.trim(), options: null }
    if (k === 'mc') {
      const lines = extra.value.split('\n').map((x) => x.trim()).filter(Boolean)
      c.options = lines.map((label, i) => ({ key: `o${i + 1}`, label }))
    }
    if (k === 'ou') c.line = Number(extra.value.trim())
    return swap({ custom: c })
  }
  return h('div', { class: 'swap' },
    h('b', { text: `Replace ${tie ? 'the tie-break' : `question ${q.position}`}` }),
    h('div', { class: 'f' }, h('label', { for: 'swap-pool', text: 'From the pool' }), pick,
      h('button', { class: 'btn sm', type: 'button', text: 'Use this question', onclick: () => swap({ poolQuestionId: Number(pick.value) }) })),
    h('div', { class: 'f' }, h('label', { for: 'custom-prompt', text: 'Or write your own' }), kind, prompt, tie ? null : extra,
      h('button', { class: 'btn sm sec2', type: 'button', text: 'Use my question', onclick: custom })),
    h('button', { class: 'btn sm sec2', type: 'button', text: 'Cancel', onclick: () => { state.swapPos = null; state.swap = null; renderQuestions() } }))
}

// ---------- 4. lock ----------
const totalEmpty = (e) => QUARTERS.reduce((t, q) => t + e[q], 0)
const emptyLine = (e) => QUARTERS.map((q) => `${QNAME[q]} ${e[q]}`).join(' · ')

function lockSheet(empty) {
  const total = totalEmpty(empty)
  openSheet({
    title: 'Lock the game?',
    body: [
      total ? h('div', { class: 'box warn' }, h('b', { text: `${total} of 400 squares are empty` }), ` (${emptyLine(empty)}). They stay empty and are not assigned to anyone.`)
        : h('div', { class: 'box ok', text: 'All 400 squares are claimed.' }),
      h('div', { class: 'box bad' }, h('b', { text: 'This cannot be undone. ' }), 'Numbers are drawn once for all four boards, and squares and trivia answers close for good. There is no unlock.'),
    ],
    ok: total ? `Lock with ${total} empty squares` : 'Lock game',
    danger: true,
    action: async () => {
      try {
        await write(() => api(`${base()}/lock`, { method: 'POST', body: { confirmEmpty: total > 0 } }))
      } catch (err) {
        // The count changed since it was shown: show the server's fresh count and ask again.
        if (err instanceof ApiError && err.status === 409) {
          refresh()
          lockSheet(err.data?.emptySquares ?? empty)
          return false
        }
        handleError(err)
        refresh()
        return true
      }
      await refresh()
      toast('Game locked. Numbers are drawn.', 'info')
      return true
    },
  })
  $('sheet-ok').dataset.lockSheet = '1'
}
function renderLock() {
  const v = state.view
  const sec = $('step-lock').querySelector('.sec')
  if (!v || state.creating) { fill(sec, h('p', { class: 'note', text: 'Save the setup first.' })); setStep('lock', {}); return }
  const s = v.season
  if (s.locked) {
    fill(sec, h('div', { class: 'box ok' }, h('b', { text: `Locked at ${when(s.lockedAt)}.` }), ' Numbers are drawn; squares and answers are closed.'),
      h('div', { class: 'note', text: 'There is no unlock. Scores and trivia answers can still be entered and corrected below; every change is logged.' }))
    setStep('lock', { chip: 'Locked', chipClass: 'ok', done: true })
    return
  }
  const total = totalEmpty(v.emptySquares)
  const unpaid = v.players.filter((p) => !p.paid).map((p) => p.name)
  fill(sec,
    total ? h('div', { class: 'box warn' }, h('b', { text: `${total} of 400 squares are empty` }), ` across the four boards (${emptyLine(v.emptySquares)}). Empty squares stay empty and are not assigned.`,
      unpaid.length ? ` Unpaid players: ${unpaid.join(', ')}.` : '')
      : h('div', { class: 'box ok', text: 'All 400 squares are claimed.' }),
    h('div', { class: 'box bad' }, h('b', { text: 'This cannot be undone.' }), ' Locking draws the numbers once for all four boards and closes squares and trivia answers. There is no unlock.'),
    h('button', { class: 'btn danger', type: 'button', text: 'Lock game now', onclick: () => lockSheet(state.view.emptySquares) }),
    h('div', { class: 'kv', style: 'margin-top:10px;align-items:center' }, h('span', { text: 'Auto-lock 30 min before kickoff' }),
      h('button', { class: 'tg', type: 'button', role: 'switch', 'aria-checked': String(s.autolockEnabled), 'aria-label': 'Auto-lock 30 min before kickoff',
        onclick: () => act(() => api(base(), { method: 'PATCH', body: { autolockEnabled: !s.autolockEnabled } })) })),
    h('div', { class: 'note', style: 'text-align:center', text: s.autolockEnabled
      ? `Auto-locks 30 min before kickoff, ${when(autoLockAt(s.kickoffAt))} (${until(autoLockAt(s.kickoffAt), 'auto-lock time has passed')}), before the anthem and coin toss`
      : 'Auto-lock is off: lock the game yourself before the anthem and coin toss.' }),
  )
  setStep('lock', { chip: 'Next', chipClass: 'warn', now: v.trivia.questions.length > 0 && v.players.length > 0 })
}

// ---------- 5. results ----------
function teamAbbr(v, side) { return v.season.teams[side].abbr }
function optionsOf(q) {
  if (q.kind === 'ou') return [{ key: 'over', label: 'Over' }, { key: 'under', label: 'Under' }]
  if (q.kind === 'mc') return (q.options || []).map((o) => ({ key: String(o.key), label: String(o.label ?? o.key) }))
  return []
}
const labelOf = (q, key) => optionsOf(q).find((o) => o.key === key)?.label ?? key

function renderResults() {
  const v = state.view
  const sec = $('step-results').querySelector('.sec')
  if (!v || state.creating) { fill(sec, h('p', { class: 'note', text: 'Save the setup first.' })); setStep('results', {}); return }
  if (!v.season.locked) {
    fill(sec, h('p', { class: 'note', text: 'Scores, trivia answers and payouts open here once the game is locked.' }))
    setStep('results', { chip: 'After lock' })
    return
  }
  const finalDone = v.results.find((r) => r.quarter === 'FINAL')?.complete
  fill(sec, scoreSection(v), triviaSection(v), payoutSection(v))
  setStep('results', finalDone && v.trivia.triviaComplete && !v.trivia.needsAdminDecision && !v.results.some((r) => r.needsAdminDecision)
    ? { chip: 'Complete', chipClass: 'ok', done: true } : { chip: 'In play', chipClass: 'live', now: true })
}

function scoreSection(v) {
  const A = teamAbbr(v, 'A'), B = teamAbbr(v, 'B')
  if (!state.score) {
    const q = QUARTERS.find((x) => !v.scores[x]) ?? 'FINAL'
    state.score = { q, a: v.scores[q]?.a ?? '', b: v.scores[q]?.b ?? '' }
  }
  const sd = state.score
  const qSel = h('select', { class: 'in', id: 'score-q', 'data-k': 'score-q', onchange: (e) => {
    const q = e.target.value
    state.score = { q, a: v.scores[q]?.a ?? '', b: v.scores[q]?.b ?? '' }
    renderResults()
  } }, QUARTERS.map((q) => h('option', { value: q, text: QLONG[q] })))
  qSel.value = sd.q
  const input = (side, abbr) => h('input', { class: 'in', type: 'number', min: 0, inputmode: 'numeric', 'aria-label': `${abbr} score`, placeholder: abbr, 'data-k': `score-${side}`, value: sd[side],
    oninput: (e) => { sd[side] = e.target.value } })
  const save = async () => {
    const a = Number(sd.a), b = Number(sd.b)
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0 || sd.a === '' || sd.b === '') { toast('Enter both scores as whole numbers.'); return }
    const ok = await act(() => api(`${base()}/scores/${sd.q}`, { method: 'PUT', body: { a, b } }))
    if (ok) { state.score = null; renderResults() }
  }
  return [
    h('h4', { text: 'Score' }),
    QUARTERS.map((q) => {
      const sc = v.scores[q]
      return h('div', { class: 'kv' }, h('span', { text: `${QNAME[q]} end` }),
        sc ? h('b', { text: `${A} ${sc.a} - ${B} ${sc.b} · ${sc.source === 'manual' ? 'manual' : 'auto'}` }) : h('b', { style: 'color:var(--mute)', text: 'waiting for feed' }))
    }),
    h('div', { class: 'note', text: 'If the feed is down or wrong, enter or correct a quarter-end score by hand. Manual scores win over the feed and are logged.' }),
    h('div', { class: 'f' }, h('label', { for: 'score-q', text: 'Quarter' }), qSel),
    h('div', { class: 'row' }, input('a', A), input('b', B)),
    h('button', { class: 'btn sec2', type: 'button', style: 'margin-top:8px', text: `${v.scores[sd.q] ? 'Correct' : 'Save'} ${sd.q} score (logged)`, 'aria-label': `Save ${sd.q} score`, onclick: save }),
    h('button', { class: 'btn sm sec2', type: 'button', style: 'margin-top:8px', text: 'Check the score feed now', onclick: async () => {
      const r = await act(() => api(`${base()}/poll`, { method: 'POST', body: {} }))
      if (r && r.changedQuarters) toast(r.changedQuarters.length ? `Updated ${r.changedQuarters.join(', ')}` : 'No new quarter scores yet', 'info')
    } }),
  ]
}

function triviaSection(v) {
  const qs = v.trivia.questions
  const done = qs.filter((q) => q.voided || q.correct != null).length
  return [
    h('h4', { text: `Trivia answers (${done} of ${qs.length} set)` }),
    h('div', {}, qs.map((q) => triviaRow(q))),
    leaderboard(v),
  ]
}

function triviaRow(q) {
  const saveCorrect = (value) => act(async () => {
    await api(`${base()}/questions/${q.id}/correct`, { method: 'PUT', body: { correct: String(value) } })
    state.drafts.delete(q.id)
  })
  const voidBtn = q.voided ? null : h('button', { class: 'pill void', type: 'button', text: 'Void', onclick: () => openSheet({
    title: `Void question ${q.isTiebreak ? '(tie-break)' : q.position}?`,
    body: [h('p', { text: q.prompt }), h('p', { text: 'Nobody scores this question. Use it when the event never happened. This is logged.' })],
    ok: 'Void question', danger: true,
    action: async () => (await act(() => api(`${base()}/questions/${q.id}/void`, { method: 'POST', body: {} }))) !== undefined,
  }) })
  const head = h('p', { text: `${q.isTiebreak ? 'Tie-break' : q.position + '.'} ${q.prompt}${q.kind === 'ou' && q.line != null ? ` (over/under ${q.line})` : ''}` })
  if (q.voided) return h('div', { class: 'tr void', 'data-pos': q.position, 'data-qid': q.id }, head, h('div', { class: 'a' }, h('span', { class: 'chip', text: 'Voided' })))
  // Pre-fill (never save) the suggested answer until the admin picks or confirms something.
  const hasDraft = state.drafts.has(q.id)
  const draft = hasDraft ? state.drafts.get(q.id) : (q.correct == null && q.suggested != null ? q.suggested : null)
  const pending = draft != null && draft !== q.correct
  const fromSuggestion = pending && draft === q.suggested && q.correct == null
  let body
  if (q.kind === 'num') {
    const inp = h('input', { class: 'in', type: 'number', min: 0, inputmode: 'numeric', 'aria-label': `Actual answer for ${q.isTiebreak ? 'the tie-break' : `question ${q.position}`}`, 'data-k': `num-${q.id}`,
      value: draft ?? q.correct ?? '', oninput: (e) => { state.drafts.set(q.id, e.target.value) } })
    body = [inp, h('button', { class: 'btn sm', type: 'button', text: q.correct != null ? 'Update' : 'Save answer', onclick: () => {
      const val = (state.drafts.get(q.id) ?? inp.value).trim()
      if (!/^\d+$/.test(val)) { toast('Enter a whole number.'); return }
      saveCorrect(val)
    } }), q.correct != null ? h('span', { class: 'chip ok', text: `Saved: ${q.correct}` }) : null, voidBtn]
  } else {
    body = [
      optionsOf(q).map((o) => {
        const cls = pending ? (o.key === draft ? 'pill draft' : 'pill') : (o.key === q.correct ? 'pill sel' : 'pill')
        return h('button', { class: cls, type: 'button', 'aria-pressed': String(pending ? o.key === draft : o.key === q.correct), text: o.key === q.correct && !pending ? `✓ ${o.label}` : o.label,
          'aria-label': o.label, onclick: () => {
            if (o.key === q.correct) state.drafts.delete(q.id)
            else state.drafts.set(q.id, o.key)
            renderResults()
          } })
      }),
      voidBtn,
      fromSuggestion
        ? h('div', { class: 'sug' }, h('span', {}, 'Suggested from score: ', h('b', { text: labelOf(q, draft) })),
          h('button', { class: 'btn sm', type: 'button', style: 'flex:none', text: 'Confirm', onclick: () => saveCorrect(draft) }))
        : pending ? h('div', { class: 'save-row' },
          h('button', { class: 'btn sm sec2', type: 'button', text: 'Cancel', onclick: () => { state.drafts.set(q.id, q.correct ?? null); if (q.correct == null && q.suggested == null) state.drafts.delete(q.id); renderResults() } }),
          h('button', { class: 'btn sm', type: 'button', text: 'Save answer', onclick: () => saveCorrect(draft) })) : null,
    ]
  }
  return h('div', { class: 'tr', 'data-pos': q.position, 'data-qid': q.id }, head, h('div', { class: 'a' }, body))
}

function leaderboard(v) {
  const lb = v.trivia.leaderboard
  if (!lb || !lb.length) return null
  return [
    h('h4', { text: 'Trivia leaderboard' }),
    lb.slice(0, 5).map((r) => h('div', { class: 'kv' }, h('span', { text: `${r.rank}. ${r.name}${r.winner ? ' (winner)' : ''}` }), h('b', { text: plural(r.points, 'pt') }))),
  ]
}

function payoutSection(v) {
  const players = new Map(v.players.map((p) => [p.id, p]))
  const rows = v.results.map((r) => {
    const p = r.winnerPlayerId != null ? players.get(r.winnerPlayerId) : null
    let who, sub
    if (r.waitingFor) { who = `Waiting for ${QNAME[r.waitingFor]}`; sub = `Score is in; settles once the ${QNAME[r.waitingFor]} score is entered` }
    else if (!r.complete) { who = 'Pending'; sub = r.rolledIn ? `Pays ${money(r.amount)} with rollover` : `Pays ${money(r.amount)}` }
    else if (r.winnerName) { who = [r.winnerName, ' ', h('span', { class: p?.paid ? 'chip ok' : 'chip warn', text: p?.paid ? 'paid' : 'unpaid' })]; sub = r.rolledIn ? `includes ${money(r.rolledIn)} rolled over` : null }
    else { who = 'Unclaimed square'; sub = r.quarter === 'FINAL' ? 'Nothing to roll into: your decision' : 'Rolls over to the next quarter automatically' }
    return h('div', { class: 'pay' }, h('div', { class: 'l', text: QNAME[r.quarter] }),
      h('div', { class: 'w' }, who, sub ? h('small', { text: sub }) : null), h('div', { class: 'm', text: r.waitingFor ? '—' : money(r.complete && !r.winnerName && r.quarter !== 'FINAL' ? 0 : r.amount) }))
  })
  // Everything waiting on the admin: quarters (unpaid winner / unclaimed Final) and the trivia prize.
  const open = v.results.filter((r) => r.needsAdminDecision).map((r) => ({
    key: r.quarter, unpaid: r.unpaidWinner, winnerName: r.winnerName,
    what: r.unpaidWinner ? `Unpaid winner: ${r.winnerName} (${QNAME[r.quarter]}, ${money(r.amount)}).`
      : `${QNAME[r.quarter]}: the winning square is unclaimed and there is no later quarter to roll into (${money(r.amount)}).`,
  }))
  if (v.trivia.needsAdminDecision) {
    const names = (v.trivia.leaderboard ?? []).filter((r) => r.winner && !players.get(r.id)?.paid).map((r) => r.name).join(', ')
    open.push({ key: 'TRIVIA', unpaid: true, winnerName: names, what: `Unpaid winner: ${names} (Trivia, ${money(v.trivia.prize)}).` })
  }
  return [
    h('h4', { text: 'Payout decisions' }),
    rows,
    h('div', { class: 'kv' }, h('span', { text: 'Trivia prize' }), h('b', { text: money(v.trivia.prize) })),
    open.map((r) => {
      const note = state.notes.get(r.key) ?? ''
      return h('div', { class: 'box bad decision', 'data-quarter': r.key },
        h('b', { text: r.what }), ' The game takes no action. Decide: pay out anyway, or reassign, and note what you decided (logged).',
        h('label', { for: `note-${r.key}`, text: `Decision note for ${QNAME[r.key]}` }),
        h('textarea', { class: 'in', id: `note-${r.key}`, 'data-k': `note-${r.key}`, maxlength: 500, value: note, oninput: (e) => { state.notes.set(r.key, e.target.value) } }),
        h('div', { class: 'row', style: 'margin-top:8px' },
          !r.unpaid ? null : h('button', { class: 'btn sm sec2', type: 'button', text: 'Pay anyway', onclick: () => { state.notes.set(r.key, `Pay ${r.winnerName || 'out'} anyway. ${state.notes.get(r.key) ?? ''}`.trim()); renderResults() } }),
          h('button', { class: 'btn sm', type: 'button', text: 'Save decision', onclick: async () => {
            const text = (state.notes.get(r.key) ?? '').trim()
            if (!text) { toast('Write what you decided first.'); return }
            const ok = await act(() => api(`${base()}/decisions`, { method: 'POST', body: { quarter: r.key, note: text } }))
            if (ok) { state.notes.delete(r.key); renderResults() }
          } })))
    }),
    v.decisions.length ? [h('h4', { text: 'Decisions recorded' }), v.decisions.map((d) => h('div', { class: 'kv' },
      h('span', { text: `${QNAME[d.quarter] ?? d.quarter} · ${clock(d.at)}` }), h('b', { style: 'font-weight:500', text: d.note ?? '' })))] : null,
  ]
}

// ---------- audit ----------
const brief = (x) => {
  const t = x === undefined || x === null ? '' : typeof x === 'string' ? x : JSON.stringify(x)
  return t.length > 160 ? t.slice(0, 157) + '...' : t
}
function renderAudit() {
  const v = state.view
  const list = v && !state.creating ? [...v.audit].reverse() : []
  $('audit-count').textContent = list.length ? String(list.length) : ''
  fill($('audit'), list.length ? h('ul', { class: 'audit' }, list.map((e) => {
    const change = [brief(e.old), brief(e.new)].filter(Boolean)
    return h('li', {}, h('b', { text: e.action }), ` ${e.subject ?? ''} · ${e.actor} · ${when(e.at)}`,
      change.length ? h('small', { text: e.old !== undefined && e.old !== null ? `${brief(e.old)} → ${brief(e.new)}` : brief(e.new) }) : null)
  })) : h('p', { class: 'note', text: 'Nothing logged yet.' }))
}

// ---------- boot ----------
;(async () => {
  try {
    await api('/api/admin/seasons')
    await start()
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) showLogin('')
    else { $('gate').hidden = false; fill($('gate'), h('div', { class: 'big', text: '\u{1F4F6}' }), h('h1', { text: "Can't reach the game" }), h('p', { text: 'Check your connection and reload.' })) }
  }
})()
