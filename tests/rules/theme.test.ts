import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { contrastRatio, deltaE, readableText, safeTheme } from '../../netlify/lib/rules/theme'

describe('contrast', () => {
  it('computes WCAG ratios', () => {
    expect(contrastRatio('#FFFFFF', '#ffffff')).toBeCloseTo(1, 5)
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5)
  })
  it('picks readable text', () => {
    expect(readableText('#FFC20E')).toBe('#111111')
    expect(readableText('#00338D')).toBe('#ffffff')
  })
})

describe('deltaE', () => {
  it('is zero for equal colors and large for different ones', () => {
    expect(deltaE('#123456', '#123456')).toBe(0)
    expect(deltaE('#ff0000', '#0000ff')).toBeGreaterThan(50)
  })
})

describe('safeTheme', () => {
  it('falls back to neutral for team B when the colors are near-identical', () => {
    const r = safeTheme({ color: '#002244', color2: '#ffffff' }, { color: '#002a5c', color2: '#69be28' })
    expect(r.b.bg).toBe('#374151')
    expect(r.b.accent).toBe('#9ca3af')
    expect(r.a.bg).not.toBe('#374151')
  })
  it('keeps both teams when colors differ (red vs blue)', () => {
    const r = safeTheme({ color: '#a40227', color2: '#ffffff' }, { color: '#00338d', color2: '#c60c30' })
    expect(r.b.bg).not.toBe('#374151')
  })
  it('adjusts a failing color until text meets AA and outputs lower-case hex', () => {
    const r = safeTheme({ color: '#7f7f7f', color2: '#FFC20E' }, { color: '#00ff00', color2: '#808080' })
    for (const th of [r.a, r.b]) {
      expect(th.bg).toMatch(/^#[0-9a-f]{6}$/)
      expect(th.accent).toMatch(/^#[0-9a-f]{6}$/)
      expect(contrastRatio(th.bg, th.text)).toBeGreaterThanOrEqual(4.5)
    }
  })
  it('gives every real NFL team AA text and a visible accent', () => {
    const teams = JSON.parse(readFileSync(new URL('../fixtures/espn-teams.json', import.meta.url), 'utf8'))
      .sports[0].leagues[0].teams.map((t: any) => ({ color: '#' + t.team.color, color2: '#' + t.team.alternateColor }))
    expect(teams).toHaveLength(32)
    for (const a of teams) for (const b of teams.slice(0, 8)) {
      const r = safeTheme(a, b)
      for (const th of [r.a, r.b]) {
        expect(contrastRatio(th.bg, th.text)).toBeGreaterThanOrEqual(4.5)
        expect(Math.max(contrastRatio(th.accent, '#ffffff'), contrastRatio(th.accent, '#111111'))).toBeGreaterThanOrEqual(3)
      }
    }
  })
})
