// Player page (/p/<token>). Plain ES module, no framework, no build step.
// Every player-provided string is rendered with textContent (via h()), never innerHTML.
import { ApiError, clearToken, getToken, request, setToken } from './api.js'
import { applyTheme } from './theme.js'

const POLL_MS = 5000
const QUARTERS = ['Q1', 'Q2', 'Q3', 'FINAL']
const QLABEL = { Q1: 'Q1', Q2: 'Q2', Q3: 'Q3', FINAL: 'FINAL' }
const QNAME = { Q1: 'Q1', Q2: 'Q2', Q3: 'Q3', FINAL: 'Final' }

const $ = (id) => document.getElementById(id)
const state = { view: null, raw: '', tab: 'sq', quarter: 'Q1', gen: 0, writes: 0, squareBusy: false, chains: new Map(), pending: new Map(), drafts: new Map(), seq: new Map(), saveTimers: new Map(), toastTimer: 0 }

// ---------- tiny DOM helper ----------
function h(tag, props, ...kids) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue
    if (k === 'class') el.className = v
    else if (k === 'text') el.textContent = v
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'disabled') el.disabled = true
    else el.setAttribute(k, v === true ? '' : String(v))
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid))
  return el
}
const fill = (el, ...kids) => { el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false)) }

// ---------- formatting ----------
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
// Mirrors AUTO_LOCK_LEAD_MINUTES in netlify/lib/lock.ts.
const autoLockAt = (iso) => new Date(new Date(iso).getTime() - 30 * 60000).toISOString()
const money = (cents) => '$' + (cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2))
function initials(name) {
  const w = String(name).trim().split(/\s+/).filter(Boolean)
  if (w.length >= 2) return (w[0][0] + w[1][0]).toUpperCase()
  return (w[0] || '?').slice(0, 2).toUpperCase()
}
function shortName(name) {
  const w = String(name).trim().split(/\s+/).filter(Boolean)
  return w.length >= 2 ? `${w[0]} ${w[w.length - 1][0]}.` : String(name)
}

// ---------- team badges ----------
function badge(team, side, size) {
  const mono = () => h('div', { class: `logo mono ${side}`, style: `width:${size}px;height:${size}px;font-size:${Math.round(size * (team.abbr.length > 2 ? 0.31 : 0.36))}px`, role: 'img', 'aria-label': team.name, text: team.abbr })
  if (!team.logoUrl) return mono()
  const img = h('img', { class: 'logo', src: team.logoUrl, alt: team.name, width: size, height: size, decoding: 'async', referrerpolicy: 'no-referrer' })
  img.addEventListener('error', () => img.replaceWith(mono()), { once: true })
  return img
}

// ---------- toast ----------
function toast(msg, kind = 'error') {
  const t = $('toast')
  t.textContent = msg
  t.className = 'toast' + (kind === 'info' ? ' info' : '')
  t.hidden = false
  clearTimeout(state.toastTimer)
  state.toastTimer = setTimeout(() => { t.hidden = true }, 6000)
}

// ---------- gate (loading / errors before the board is shown) ----------
function gate(icon, title, text) {
  $('app').hidden = true
  const g = $('gate')
  g.hidden = false
  fill(g, h('div', { class: 'big', 'aria-hidden': 'true', text: icon }), h('h1', { text: title }), text ? h('p', { text }) : null)
}

// ---------- data ----------
function tokenFromPath() {
  const m = location.pathname.match(/^\/p\/([^/?#]+)/)
  if (!m) return null
  try { return decodeURIComponent(m[1]).trim() } catch { return null }
}

// Writes (claim / release / answer) bump `gen` when they start and when they finish. A view whose
// request started before the latest bump, or that arrives while a write is still in flight, may predate
// that write, so it is thrown away rather than rendered. A refresh asked for while one is running is
// queued (not dropped), and the returned promise settles once a view fetched after the ask is applied.
async function write(fn) {
  state.writes++; state.gen++
  try { return await fn() } finally { state.writes--; state.gen++ }
}

let refreshing = null
let again = false
function refresh() {
  if (refreshing) { again = true; return refreshing }
  refreshing = (async () => {
    try {
      do { again = false; await fetchView() } while (again)
    } finally { refreshing = null }
  })()
  return refreshing
}

async function fetchView() {
  const gen = state.gen
  try {
    const view = await request('/api/player/view')
    if (state.writes > 0) return // the write's own refresh will fetch after it lands
    if (gen !== state.gen) { again = true; return } // started before a write finished: stale
    const raw = JSON.stringify(view)
    if (raw !== state.raw) { state.raw = raw; state.view = view; render() }
    $('gate').hidden = true
    $('app').hidden = false
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      clearToken()
      stopPolling()
      gate('\u{1F6AB}', "You're not on the list", 'This link is not valid. Ask the organizer for your personal link or QR code.')
    } else if (err instanceof ApiError && err.status === 403) {
      // With a board already showing, keep the last view and just say so.
      if (state.view) toast('Too many attempts from this network. Showing the last update; retrying shortly.')
      else gate('\u23F3', 'Too many attempts', 'Please wait a few minutes and try your link again.')
    } else if (!state.view) {
      gate('\u{1F4F6}', "Can't reach the game", 'Check your connection. Retrying automatically...')
    }
  }
}

let timer = 0
function startPolling() { if (!timer) timer = setInterval(() => { if (!document.hidden) refresh() }, POLL_MS) }
function stopPolling() { clearInterval(timer); timer = 0 }
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopPolling()
  else if (getToken()) { refresh(); startPolling() }
})

// ---------- render ----------
function render() {
  const v = state.view
  if (!v) return
  applyTheme(v.season)
  document.title = `${v.season.name} - Squares`
  renderHeader(v)
  renderBanner(v)
  renderSquares(v)
  renderTrivia(v)
  renderWinners(v)
  if (v.season.locked && !$('sheet').hidden) closeSheet()
}

function latestScore(v) {
  for (const q of [...QUARTERS].reverse()) if (v.scores[q]) return { q, s: v.scores[q] }
  return null
}

function renderHeader(v) {
  const { teamA, teamB } = v.season
  for (const [side, team] of [['a', teamA], ['b', teamB]]) {
    const tm = document.querySelector(`header .tm.${side}`)
    const slot = tm.querySelector('.logo-slot')
    if (slot.dataset.key !== `${team.abbr}|${team.logoUrl}`) {
      slot.dataset.key = `${team.abbr}|${team.logoUrl}`
      fill(slot, badge(team, side, 48))
    }
    tm.querySelector('.name').textContent = team.name.toUpperCase()
  }
  $('abA').textContent = teamA.abbr
  $('abB').textContent = teamB.abbr
  const last = latestScore(v)
  $('sa').textContent = last ? last.s.a : 0
  $('sb').textContent = last ? last.s.b : 0
  const finalDone = v.results.find((r) => r.quarter === 'FINAL')?.complete
  $('clock').textContent = finalDone ? 'FINAL' : last ? `After ${QNAME[last.q]}` : `Kickoff ${time(v.season.kickoffAt)}`
  fill(document.querySelector('[data-testid=me]'), 'Playing as ', h('b', { text: v.me.name }))
}

function renderBanner(v) {
  const b = $('banner')
  if (v.season.locked) {
    const sub = state.tab === 'tr' ? 'Your answers are final.' : 'Numbers are drawn. Squares and answers can no longer change.'
    fill(b, h('div', { class: 'banner lock' }, h('span', { class: 'ico', 'aria-hidden': 'true', text: '\u{1F512}' }),
      h('div', {}, `Game locked at ${time(v.season.lockedAt)}`, h('small', { text: sub }))))
  } else if (state.tab === 'sq') {
    fill(b, h('div', { class: 'banner pre' }, h('span', { class: 'ico', 'aria-hidden': 'true', text: '\u{1F3B2}' }),
      h('div', {}, 'Numbers are drawn at lock', h('small', {
        text: `Pick your squares now. Row and column numbers appear when the admin locks the game (auto-locks 30 min before kickoff, at ${time(autoLockAt(v.season.kickoffAt))}).`,
      }))))
  } else fill(b)
}

/** The winning cell of a completed quarter, or null. Rows follow Team A's last digit, columns Team B's. */
function winningCell(v, q) {
  const board = v.boards[q], score = v.scores[q]
  const done = v.results.find((r) => r.quarter === q)?.complete
  if (!done || !score || !board.rowNumbers || !board.colNumbers) return null
  return { row: board.rowNumbers.indexOf(score.a % 10), col: board.colNumbers.indexOf(score.b % 10) }
}

function renderSquares(v) {
  const q = state.quarter
  const locked = v.season.locked
  const { teamA, teamB } = v.season
  const board = v.boards[q]

  // quarter switcher
  const firstOpen = v.results.findIndex((r) => !r.complete)
  const kicked = Date.now() >= new Date(v.season.kickoffAt).getTime()
  fill($('seg'), QUARTERS.map((qq, i) => {
    const r = v.results.find((x) => x.quarter === qq)
    const sub = !locked ? 'open' : r?.complete ? '✓ done' : i === firstOpen && kicked ? 'live' : 'upcoming'
    return h('button', { class: qq === q ? 'on' : '', 'aria-pressed': String(qq === q), onclick: () => { state.quarter = qq; renderSquares(state.view) } },
      QLABEL[qq], h('small', { text: sub }))
  }))

  // meta line
  const used = v.mine[q].length
  const open = 100 - board.squares.length
  if (locked) {
    const r = v.results.find((x) => x.quarter === q)
    fill($('metaL'), h('b', { text: `${QNAME[q]} board` }), ` · ${r?.complete ? 'complete' : 'in progress'}`)
    const s = v.scores[q]
    fill($('metaR'), s && r?.complete ? h('span', { class: 'chip ok', text: `${QNAME[q]} final: ${teamA.abbr} ${s.a} - ${teamB.abbr} ${s.b}` }) : null)
  } else {
    fill($('metaL'), h('b', { text: `${QNAME[q]} board` }), ` · ${used} of ${v.season.squaresPerPlayer} squares used`)
    fill($('metaR'), h('span', { class: 'chip warn', text: `${open} open` }))
  }
  $('axisB').textContent = `→ ${teamB.name.toUpperCase()} (across)`
  $('axisA').textContent = `${teamA.name.toUpperCase()} (down) ↓`

  // board
  const byCell = new Map(board.squares.map((s) => [`${s.row},${s.col}`, s]))
  const win = winningCell(v, q)
  const head = h('tr', {}, h('th', { class: 'corner', scope: 'col' }, h('span', { class: 'cb', text: teamB.abbr }), h('span', { class: 'ca', text: teamA.abbr })),
    Array.from({ length: 10 }, (_, c) => h('th', { class: 'num', scope: 'col', text: board.colNumbers ? String(board.colNumbers[c]) : '?' })))
  const rows = Array.from({ length: 10 }, (_, r) => h('tr', {},
    h('th', { class: 'num', scope: 'row', text: board.rowNumbers ? String(board.rowNumbers[r]) : '?' }),
    Array.from({ length: 10 }, (_, c) => {
      const s = byCell.get(`${r},${c}`)
      const isWin = !!win && win.row === r && win.col === c
      let cls = s ? (s.mine ? 'mine' : 'oth') : 'open'
      if (isWin) cls += ' win'
      const label = s ? (s.mine ? 'ME' : initials(s.playerName)) : locked ? '' : '+'
      const aria = `Row ${r + 1}, column ${c + 1}: ${s ? (s.mine ? 'your square' : `taken by ${s.playerName}`) : 'open'}${isWin ? ', winner' : ''}`
      const btn = h('button', { class: `c ${cls}`, 'data-cell': `${r},${c}`, 'aria-label': aria, title: s ? s.playerName : null, disabled: locked, onclick: () => tapCell(r, c) },
        label, isWin ? [h('br'), '★'] : null)
      return h('td', {}, btn)
    })))
  fill($('board'), h('thead', {}, head), h('tbody', {}, rows))
}

// ---------- claiming ----------
let sheetAction = null
function openSheet({ title, text, ok, row, col, action }) {
  const v = state.view
  const board = v.boards[state.quarter]
  const rd = board.rowNumbers ? board.rowNumbers[row] : '?', cd = board.colNumbers ? board.colNumbers[col] : '?'
  fill($('sheet-tag'), badge(v.season.teamA, 'a', 18), `${v.season.teamA.abbr} ${rd}`, ' / ', badge(v.season.teamB, 'b', 18), `${v.season.teamB.abbr} ${cd}`)
  $('sheet-title').textContent = title
  $('sheet-text').textContent = text
  $('sheet-ok').textContent = ok
  $('sheet-ok').disabled = false
  sheetAction = action
  $('sheet').hidden = false
  $('sheet-ok').focus()
}
function closeSheet() { $('sheet').hidden = true; sheetAction = null }
$('sheet-cancel').addEventListener('click', closeSheet)
$('sheet-bg').addEventListener('click', closeSheet)
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('sheet').hidden) closeSheet() })
$('sheet-ok').addEventListener('click', async () => {
  const act = sheetAction
  if (!act) return
  $('sheet-ok').disabled = true
  closeSheet()
  await act()
})

function tapCell(row, col) {
  const v = state.view
  if (!v || v.season.locked || state.squareBusy) return // ignore taps while a claim/release is in flight
  const q = state.quarter
  const s = v.boards[q].squares.find((x) => x.row === row && x.col === col)
  const cap = v.season.squaresPerPlayer
  const used = v.mine[q].length
  const where = `${QNAME[q]} board, column ${col + 1}, row ${row + 1}.`
  if (s && !s.mine) return toast(`Taken by ${s.playerName}.`, 'info')
  if (s && s.mine) {
    return openSheet({ title: 'Release this square?', text: `${where} It goes back to the open pool and anyone can claim it.`, ok: 'Release square', row, col,
      action: () => send('release', q, row, col) })
  }
  if (used >= cap) return toast(`You've used all ${cap} of your ${QNAME[q]} squares. Release one to pick another.`)
  openSheet({ title: 'Claim this square?', text: `${where} You have ${used} of ${cap} squares used on ${QNAME[q]}; this makes ${used + 1}.`, ok: 'Claim square', row, col,
    action: () => send('claim', q, row, col) })
}

async function send(kind, quarter, row, col) {
  state.squareBusy = true
  try {
    await write(() => request(`/api/player/${kind}`, { method: 'POST', body: { quarter, row, col } }))
    $('toast').hidden = true
  } catch (err) {
    state.squareBusy = false
    await refresh()
    const code = err instanceof ApiError ? err.code : null
    const cap = state.view?.season.squaresPerPlayer
    if (code === 'TAKEN') {
      const s = state.view?.boards[quarter].squares.find((x) => x.row === row && x.col === col)
      toast(s ? `Taken - ${shortName(s.playerName)} just grabbed that square. Pick another.` : 'That square was just taken. Pick another.')
    } else if (code === 'LOCKED') toast('The game is locked - squares can no longer change.')
    else if (code === 'CAP') toast(`Square limit reached: you've used all ${cap} of your ${QNAME[quarter]} squares.`)
    else toast(err instanceof ApiError && err.status ? (err.message || 'Something went wrong.') : 'No connection - try again.')
    return
  }
  state.squareBusy = false
  await refresh()
}

// ---------- trivia ----------
const optLabel = (q, key) => {
  if (q.kind === 'ou') return key === 'over' ? 'Over' : key === 'under' ? 'Under' : key
  if (q.kind === 'num') return key
  const o = (q.options || []).find((x) => x && x.key === key)
  return o ? String(o.label ?? o.key) : key
}

function renderTrivia(v) {
  const locked = v.season.locked
  // Do not yank the tie-break input out from under someone typing, unless the game has locked:
  // then the sheet must switch to its locked state (input disabled) at once.
  const active = document.activeElement
  if (active && active.tagName === 'INPUT' && $('qs').contains(active)) {
    if (!locked) return
    active.blur()
  }
  if (locked && state.drafts.size) {
    // Unsaved tie-break drafts can no longer be saved; show the saved answer, not the draft.
    for (const { t } of state.saveTimers.values()) clearTimeout(t)
    state.saveTimers.clear()
    state.drafts.clear()
  }
  const qs = [...v.trivia.questions].sort((a, b) => a.position - b.position)
  const scored = qs.filter((q) => !q.isTiebreak)
  const answered = scored.filter((q) => q.myAnswer != null).length
  const graded = scored.filter((q) => !q.voided && q.correct != null)
  const right = graded.filter((q) => q.myAnswer === q.correct).length

  if (!qs.length) {
    fill($('chip')); $('track').style.width = '0'
    $('saved').textContent = ''
    fill($('qs'), h('div', { class: 'card empty', text: 'The trivia questions are not ready yet. Check back soon.' }))
    fill($('lbd')); $('todo').hidden = true
    return
  }
  if (locked) {
    $('chip').className = 'chip'
    $('chip').textContent = graded.length ? `${right} / ${scored.length} correct` : 'Locked'
    $('track').style.width = `${graded.length ? (right / scored.length) * 100 : 0}%`
    $('track').style.background = 'var(--a)'
    $('saved').textContent = "Everyone's answers are now visible. Admin enters results as events happen."
  } else {
    $('chip').className = 'chip ' + (answered === scored.length ? 'ok' : 'warn')
    $('chip').textContent = `${answered} of ${scored.length} answered`
    $('track').style.width = `${(answered / scored.length) * 100}%`
    $('track').style.background = ''
    $('saved').textContent = `Answers save as you tap. You can change them until the game locks (auto-locks 30 min before kickoff, at ${time(autoLockAt(v.season.kickoffAt))}).`
  }
  fill($('qs'), qs.map((q) => questionCard(q, locked)))

  const left = scored.length - answered
  $('todo').hidden = locked || left === 0
  $('todo').firstElementChild.textContent = `Answer ${left} more to finish`

  const lb = v.trivia.leaderboard
  fill($('lbd'), locked && lb && lb.length ? h('div', { class: 'lbd' }, h('b', { text: 'Leaderboard' }),
    lb.map((r) => h('div', { class: 'lb' + (r.id === v.me.id ? ' me' : '') },
      h('b', { text: String(r.rank) }), h('span', {}, r.id === v.me.id ? `${r.name} (you)` : r.name, r.winner ? ' \u{1F3C6}' : ''), h('em', { text: String(r.points) })))) : null)
}

function chipFor(q, locked) {
  if (locked) return null
  const p = state.pending.get(q.id)
  if (p === 'saving') return h('span', { class: 'chip', text: 'Saving…' })
  if (q.myAnswer == null) return h('span', { class: 'chip warn', text: q.isTiebreak ? 'Required for tie' : 'Unanswered' })
  return h('span', { class: 'chip ok', text: '✓ Saved' })
}

function questionCard(q, locked) {
  const todo = !locked && q.myAnswer == null
  const kind = q.isTiebreak ? 'Tie-break · scores no point' : `Question ${q.position} · ${q.kind === 'ou' ? 'Over / under' : 'Multiple choice'}`
  const card = h('div', { class: 'q' + (todo ? ' todo' : '') + (q.isTiebreak ? ' tb' : ''), 'data-qid': q.id },
    h('div', { class: 'n' }, h('span', { text: kind }), chipFor(q, locked)),
    h('h3', { text: q.prompt }))

  if (q.kind === 'num') card.append(numberInput(q, locked))
  else {
    const opts = q.kind === 'ou' ? [{ key: 'over', label: 'Over' }, { key: 'under', label: 'Under' }] : (q.options || []).map((o) => ({ key: o.key, label: String(o.label ?? o.key) }))
    card.append(h('div', { class: 'opts' + (q.kind === 'ou' ? ' two' : '') }, opts.map((o) => {
      let cls = 'o'
      if (q.myAnswer === o.key) cls += ' sel'
      if (locked && !q.voided && q.correct != null) {
        if (o.key === q.correct) cls = 'o ok'
        else if (q.myAnswer === o.key) cls = 'o bad'
      }
      const inner = q.kind === 'ou'
        ? [h('span', { text: o.label }), q.line != null ? h('small', { text: `line ${q.line}` }) : null]
        : [h('span', { class: 'dot', 'aria-hidden': 'true' }), h('span', { text: o.label })]
      return h('button', { class: cls, disabled: locked, 'aria-pressed': String(q.myAnswer === o.key), onclick: () => saveAnswer(q, o.key) }, inner)
    })))
  }

  if (locked) {
    let res
    if (q.voided) res = h('div', { class: 'res none', text: 'Voided - event did not happen. Nobody scores this one.' })
    else if (q.isTiebreak) {
      res = q.correct != null
        ? h('div', { class: 'res none', text: `Actual: ${q.correct}` + (q.myAnswer != null ? ` · your guess ${q.myAnswer} (off by ${Math.abs(Number(q.myAnswer) - Number(q.correct))})` : ' · no guess') })
        : h('div', { class: 'res none', text: 'Result pending' })
    } else if (q.correct == null) res = h('div', { class: 'res none', text: q.myAnswer == null ? 'No answer - no point' : 'Result pending' })
    else if (q.myAnswer == null) res = h('div', { class: 'res none', text: 'No answer - no point' })
    else if (q.myAnswer === q.correct) res = h('div', { class: 'res ok', text: '✓ Correct +1' })
    else res = h('div', { class: 'res bad', text: `✗ Correct answer: ${optLabel(q, q.correct)}` })
    card.append(res)
    const answers = q.answers || []
    card.append(h('div', { class: 'everyone' }, h('b', { text: "Everyone's answers" }),
      answers.length
        ? h('ul', {}, answers.map((a) => h('li', {}, h('span', { text: a.playerName }), h('span', { text: optLabel(q, a.value) }))))
        : h('span', { class: 'empty', text: 'Nobody answered.' })))
  } else if (q.isTiebreak) {
    card.append(h('div', { class: 'note', text: 'If players tie on points, the closest number wins. Leave it blank and you lose any tie.' }))
  }
  return card
}

function numberInput(q, locked) {
  const val = state.drafts.has(q.id) ? state.drafts.get(q.id) : (q.myAnswer ?? '')
  const input = h('input', { inputmode: 'numeric', pattern: '[0-9]*', placeholder: 'Your number', 'aria-label': q.prompt, disabled: locked, value: val })
  input.value = val
  const queue = (now) => {
    const v = input.value.replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, 6)
    if (input.value !== v) input.value = v
    state.drafts.set(q.id, v)
    clearTimeout(state.saveTimers.get(q.id)?.t)
    state.saveTimers.delete(q.id)
    if (!v || v === q.myAnswer) return
    state.pending.set(q.id, 'saving')
    updateCardChip(q)
    const run = () => { state.saveTimers.delete(q.id); saveAnswer(q, v) }
    state.saveTimers.set(q.id, { run, t: setTimeout(run, now ? 0 : 700) })
  }
  input.addEventListener('input', () => queue(false))
  input.addEventListener('change', () => queue(true))
  const step = (d) => { input.value = String(Math.max(0, (Number(input.value) || 0) + d)); queue(false) }
  return h('div', { class: 'numin' },
    h('button', { disabled: locked, 'aria-label': 'Decrease', onclick: () => step(-1), text: '−' }),
    input,
    h('button', { disabled: locked, 'aria-label': 'Increase', onclick: () => step(1), text: '+' }))
}

function updateCardChip(q) {
  const card = $('qs').querySelector(`[data-qid="${q.id}"]`)
  const n = card?.querySelector('.n')
  if (!n) return
  n.querySelector('.chip')?.remove()
  const chip = chipFor(q, state.view.season.locked)
  if (chip) n.append(chip)
  card.classList.toggle('todo', q.myAnswer == null)
}

// Leaving the page with a tie-break save still debouncing: send it now (keepalive survives unload).
addEventListener('pagehide', () => {
  for (const [id, { t }] of state.saveTimers) {
    clearTimeout(t)
    request('/api/player/answer', { method: 'POST', body: { questionId: id, value: state.drafts.get(id) }, keepalive: true }).catch(() => {})
  }
  state.saveTimers.clear()
})

async function saveAnswer(q, value) {
  const v = state.view
  if (!v || v.season.locked) return
  const live = v.trivia.questions.find((x) => x.id === q.id)
  const seq = (state.seq.get(q.id) ?? 0) + 1
  state.seq.set(q.id, seq)
  live.myAnswer = value // optimistic; polls are discarded while the save is in flight
  state.pending.set(q.id, 'saving')
  if (q.kind === 'num') updateCardChip(live)
  else renderTrivia(v)
  // One save per question at a time, and only the latest value is sent.
  const prev = state.chains.get(q.id) ?? Promise.resolve()
  const job = prev.then(() => (state.seq.get(q.id) === seq
    ? write(() => request('/api/player/answer', { method: 'POST', body: { questionId: q.id, value } }))
    : 'superseded'))
  state.chains.set(q.id, job.catch(() => {}))
  try {
    if ((await job) === 'superseded') return
  } catch (err) {
    if (state.seq.get(q.id) !== seq) return
    state.pending.delete(q.id)
    state.drafts.delete(q.id)
    if (err instanceof ApiError && err.code === 'LOCKED') toast('The game is locked - answers can no longer change.')
    else toast(err instanceof ApiError && err.status ? `Not saved: ${err.message}` : 'Not saved - no connection. Try again.')
    state.raw = '' // re-render from what the server holds
    await refresh()
    return
  }
  if (state.seq.get(q.id) !== seq) return // a newer answer for this question is on its way
  state.pending.delete(q.id)
  if (state.drafts.get(q.id) === value) state.drafts.delete(q.id)
  // Re-read state.view: it may have been replaced while the save was in flight.
  const cur = state.view.trivia.questions.find((x) => x.id === q.id)
  if (cur) cur.myAnswer = value
  if (q.kind === 'num') { if (cur) updateCardChip(cur); renderTriviaProgress() } else renderTrivia(state.view)
  state.raw = '' // force the next view (fetched after the save) to be applied
  await refresh()
}

function renderTriviaProgress() {
  const v = state.view
  const scored = v.trivia.questions.filter((q) => !q.isTiebreak)
  const answered = scored.filter((q) => q.myAnswer != null).length
  $('chip').className = 'chip ' + (answered === scored.length ? 'ok' : 'warn')
  $('chip').textContent = `${answered} of ${scored.length} answered`
  $('track').style.width = `${(answered / scored.length) * 100}%`
}

// ---------- winners ----------
function renderWinners(v) {
  const { teamA, teamB } = v.season
  const rows = v.results.map((r) => {
    const q = r.quarter
    const s = v.scores[q]
    if (r.complete) {
      const detail = s ? `${teamA.abbr} ${s.a} - ${teamB.abbr} ${s.b} · square ${s.a % 10} / ${s.b % 10}` : ''
      return h('div', { class: 'win-row' + (r.winnerName ? '' : ' pending') },
        h('div', { class: 'wq', text: QNAME[q] }),
        h('div', { class: 'who' }, r.winnerName ?? (q === 'FINAL' ? 'No winner - organizer decides' : 'Empty square - rolls over'), h('small', { text: detail + (r.rolledIn ? ` · includes ${money(r.rolledIn)} rollover` : '') })),
        h('div', { class: 'amt', text: money(r.winnerName ? r.amount : v.payouts.perQuarter[q] + r.rolledIn) }))
    }
    const idx = QUARTERS.indexOf(q)
    const prevDone = idx === 0 ? v.season.locked && Date.now() >= new Date(v.season.kickoffAt).getTime() : v.results[idx - 1]?.complete
    return h('div', { class: 'win-row pending' },
      h('div', { class: 'wq', text: QNAME[q] }),
      h('div', { class: 'who' }, prevDone ? 'In progress' : 'Not started', h('small', { text: `Pays ${money(r.amount)}${r.rolledIn ? ` (includes ${money(r.rolledIn)} rollover)` : ' (+ any rollover)'}` })),
      h('div', { class: 'amt', text: money(r.amount) }))
  })
  const lb = v.trivia.leaderboard
  const triviaWinners = v.trivia.triviaComplete && lb ? lb.filter((r) => r.winner).map((r) => r.name) : []
  if (v.trivia.prize > 0) {
    rows.push(h('div', { class: 'win-row' + (triviaWinners.length ? '' : ' pending') },
      h('div', { class: 'wq', text: 'Trivia' }),
      h('div', { class: 'who' }, triviaWinners.length ? triviaWinners.join(', ') : 'Decided after the game', h('small', { text: triviaWinners.length > 1 ? 'Split between the winners' : 'Most correct answers; tie-break decides ties' })),
      h('div', { class: 'amt', text: money(v.trivia.prize) })))
  }
  const intro = v.results.some((r) => r.complete) ? null : h('div', { class: 'empty', style: 'padding-bottom:6px', text: 'Winners appear here as each quarter ends.' })
  fill($('winlist'), intro, rows)
  fill($('pot'), h('span', { text: `Pot ${money(v.payouts.pot)}` }), h('span', { text: `Buy-in ${money(v.payouts.buyIn)}` }))
}

// ---------- tabs ----------
function setTab(tab) {
  state.tab = tab
  for (const b of document.querySelectorAll('.tabs [role=tab]')) {
    const on = b.dataset.tab === tab
    b.classList.toggle('on', on)
    b.setAttribute('aria-selected', String(on))
  }
  for (const id of ['sq', 'tr', 'wi']) $(`p-${id}`).classList.toggle('on', id === tab)
  document.body.classList.toggle('compact', tab === 'tr')
  if (state.view) renderBanner(state.view)
  scrollTo({ top: 0 })
}
for (const b of document.querySelectorAll('.tabs [role=tab]')) b.addEventListener('click', () => setTab(b.dataset.tab))

// ---------- boot ----------
const fromPath = tokenFromPath()
if (fromPath) setToken(fromPath)
if (!getToken()) {
  gate('\u{1F4F1}', 'Open your personal link', 'Scan the QR code the organizer sent you to join the game.')
} else {
  refresh()
  startPolling()
}
