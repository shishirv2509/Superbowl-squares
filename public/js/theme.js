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
