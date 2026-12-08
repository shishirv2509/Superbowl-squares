export type TeamColors = { color: string; color2: string }
export type TeamTheme = { bg: string; text: string; accent: string }

const WHITE = '#ffffff'
const DARK = '#111111'
const NEUTRAL_BG = '#374151'
const NEUTRAL_ACCENT = '#9ca3af'

type Rgb = [number, number, number]

function parse(hex: string): Rgb {
  let h = hex.trim().replace(/^#/, '')
  if (h.length === 3) h = h.split('').map((c) => c + c).join('')
  const n = parseInt(h, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function toHex([r, g, b]: Rgb): string {
  return '#' + [r, g, b].map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')
}

function luminance(hex: string): number {
  const [r, g, b] = parse(hex).map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrastRatio(hexA: string, hexB: string): number {
  const a = luminance(hexA)
  const b = luminance(hexB)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

export function readableText(bg: string): '#ffffff' | '#111111' {
  return contrastRatio(bg, WHITE) >= contrastRatio(bg, DARK) ? WHITE : DARK
}

function lab(hex: string): [number, number, number] {
  const [r, g, b] = parse(hex).map((v) => {
    const c = v / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
  const y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b
  const z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116)
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))]
}

/** CIE76 colour difference. */
export function deltaE(hexA: string, hexB: string): number {
  const [l1, a1, b1] = lab(hexA)
  const [l2, a2, b2] = lab(hexB)
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2)
}

// Mix toward black or white in 5% steps until `ok` holds; the better direction is the
// one that needs fewer steps (the original colour if it already passes).
function adjust(hex: string, ok: (c: string) => boolean): string {
  const base = toHex(parse(hex))
  if (ok(base)) return base
  const rgb = parse(hex)
  for (let i = 1; i <= 20; i++) {
    const t = i * 0.05
    const dark = toHex(rgb.map((v) => v * (1 - t)) as Rgb)
    const light = toHex(rgb.map((v) => v + (255 - v) * t) as Rgb)
    if (ok(dark)) return dark
    if (ok(light)) return light
  }
  return ok(DARK) ? DARK : WHITE
}

function themeFor({ color, color2 }: TeamColors): TeamTheme {
  const bg = adjust(color, (c) => contrastRatio(c, readableText(c)) >= 4.5)
  const accent = adjust(color2, (c) => Math.max(contrastRatio(c, WHITE), contrastRatio(c, DARK)) >= 3)
  return { bg, text: readableText(bg), accent }
}

export function safeTheme(a: TeamColors, b: TeamColors): { a: TeamTheme; b: TeamTheme } {
  const themeA = themeFor(a)
  const themeB = themeFor(b)
  if (deltaE(a.color, b.color) < 20) {
    return { a: themeA, b: { bg: NEUTRAL_BG, text: readableText(NEUTRAL_BG), accent: NEUTRAL_ACCENT } }
  }
  return { a: themeA, b: themeB }
}
