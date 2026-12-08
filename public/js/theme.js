// Applies a season's team colours (already contrast-checked server-side by safeTheme) as CSS variables.
const lum = (hex) => {
  let h = String(hex).replace('#', '')
  if (h.length === 3) h = h.split('').map((c) => c + c).join('')
  const n = parseInt(h, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
    .map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
    .reduce((t, c, i) => t + c * [0.2126, 0.7152, 0.0722][i], 0)
}
export const contrast = (x, y) => { const a = lum(x), b = lum(y); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) }

const PAGE_BG = '#f3f5f8' // the darkest light surface team-coloured text sits on

export function applyTheme(season) {
  const root = document.documentElement.style
  const { a, b } = season.theme
  // Team colour used as text on white / the light page background: darken it until it reads at AA.
  const ink = (hex) => {
    let h = String(hex).replace('#', '')
    if (h.length === 3) h = h.split('').map((c) => c + c).join('')
    const rgb = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16))
    for (let t = 0; t <= 1; t += 0.05) {
      const c = '#' + rgb.map((v) => Math.round(v * (1 - t)).toString(16).padStart(2, '0')).join('')
      if (contrast(c, PAGE_BG) >= 4.5) return c
    }
    return '#0f172a'
  }
  root.setProperty('--a', a.bg); root.setProperty('--a-text', a.text); root.setProperty('--a2', a.accent); root.setProperty('--a-ink', ink(a.bg))
  root.setProperty('--b', b.bg); root.setProperty('--b-text', b.text); root.setProperty('--b2', b.accent); root.setProperty('--b-ink', ink(b.bg))
}

// ---- admin preview: a browser copy of netlify/lib/rules/theme.ts safeTheme, so the setup form can
// show the colours, contrast and near-identical fallback before saving. The server stays the authority.
const WHITE = '#ffffff', DARK = '#111111', NEUTRAL_BG = '#374151', NEUTRAL_ACCENT = '#9ca3af'
const rgbOf = (hex) => {
  let h = String(hex).trim().replace(/^#/, '')
  if (h.length === 3) h = h.split('').map((c) => c + c).join('')
  const n = parseInt(h, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
const toHex = (rgb) => '#' + rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')
export const readableText = (bg) => (contrast(bg, WHITE) >= contrast(bg, DARK) ? WHITE : DARK)
function labOf(hex) {
  const [r, g, b] = rgbOf(hex).map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
  const y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b
  const z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116)
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))]
}
export function deltaE(x, y) { const [a1, b1, c1] = labOf(x), [a2, b2, c2] = labOf(y); return Math.hypot(a1 - a2, b1 - b2, c1 - c2) }
function adjust(hex, ok) {
  const rgb = rgbOf(hex), base = toHex(rgb)
  if (ok(base)) return base
  for (let i = 1; i <= 20; i++) {
    const t = i * 0.05
    const dark = toHex(rgb.map((v) => v * (1 - t))), light = toHex(rgb.map((v) => v + (255 - v) * t))
    if (ok(dark)) return dark
    if (ok(light)) return light
  }
  return ok(DARK) ? DARK : WHITE
}
function themeFor({ color, color2 }) {
  const bg = adjust(color, (c) => contrast(c, readableText(c)) >= 4.5)
  const accent = adjust(color2, (c) => Math.max(contrast(c, WHITE), contrast(c, DARK)) >= 3)
  return { bg, text: readableText(bg), accent }
}
export function safeTheme(a, b) {
  const ta = themeFor(a)
  if (deltaE(a.color, b.color) < 20) return { a: ta, b: { bg: NEUTRAL_BG, text: readableText(NEUTRAL_BG), accent: NEUTRAL_ACCENT } }
  return { a: ta, b: themeFor(b) }
}
