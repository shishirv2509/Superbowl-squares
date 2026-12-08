import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { GameError } from '../netlify/lib/errors'
import { getLogo, listNflTeams, storeLogo, type BlobStore } from '../netlify/lib/teams'

const fixture = readFileSync(new URL('./fixtures/espn-teams.json', import.meta.url), 'utf8')

function memStore(): BlobStore {
  const m = new Map<string, { data: ArrayBuffer; metadata: Record<string, unknown> }>()
  return {
    async set(key, data, opts) { m.set(key, { data: data.slice(0), metadata: opts?.metadata ?? {} }) },
    async getWithMetadata(key) { return m.get(key) ?? null },
  }
}
const img = (body: Uint8Array, type = 'image/png', headers: Record<string, string> = {}) =>
  (async () => new Response(body as BodyInit, { headers: { 'content-type': type, ...headers } })) as typeof fetch

describe('listNflTeams', () => {
  it('parses the ESPN payload', async () => {
    let url = ''
    const f = (async (u: string) => { url = u; return new Response(fixture) }) as unknown as typeof fetch
    const teams = await listNflTeams(f)
    expect(url).toBe('https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams')
    expect(teams).toHaveLength(32)
    for (const t of teams) {
      expect(t.color).toMatch(/^#[0-9a-f]{6}$/)
      expect(t.key).toBe(t.key.toUpperCase())
    }
    const sea = teams.find((t) => t.key === 'SEA')!
    expect(sea.color).toBe('#002a5c')
    expect(sea.name).toBe('Seahawks')
    expect(sea.logoUrl).toBe('https://a.espncdn.com/i/teamlogos/nfl/500/sea.png')
    expect(teams.map((t) => t.name)).toEqual([...teams.map((t) => t.name)].sort((a, b) => a.localeCompare(b)))
  })
  it('falls back to #444444 and skips inactive teams', async () => {
    const body = { sports: [{ leagues: [{ teams: [
      { team: { abbreviation: 'xyz', shortDisplayName: 'Xs', isActive: true, logos: [] } },
      { team: { abbreviation: 'old', shortDisplayName: 'Olds', isActive: false, color: '000000', logos: [] } },
    ] }] }] }
    const teams = await listNflTeams((async () => new Response(JSON.stringify(body))) as unknown as typeof fetch)
    expect(teams).toEqual([{ key: 'XYZ', name: 'Xs', abbr: 'XYZ', color: '#444444', color2: '#444444', logoUrl: null }])
  })
  it('throws on a failed response', async () => {
    await expect(listNflTeams((async () => new Response('no', { status: 500 })) as unknown as typeof fetch)).rejects.toThrow()
  })
})

describe('logos', () => {
  const url = 'https://a.espncdn.com/i/teamlogos/nfl/500/sea.png'
  const rejectsInvalid = async (p: Promise<unknown>) => {
    const e = await p.then(() => null, (x) => x)
    expect(e).toBeInstanceOf(GameError)
    expect((e as GameError).code).toBe('INVALID')
  }
  it('round-trips bytes and content type', async () => {
    const s = memStore()
    const bytes = new Uint8Array([1, 2, 3, 250])
    expect(await storeLogo(s, 'SEA', url, img(bytes))).toBe('logos/SEA')
    const got = (await getLogo(s, 'logos/SEA'))!
    expect(Array.from(got.bytes)).toEqual([1, 2, 3, 250])
    expect(got.contentType).toBe('image/png')
  })
  it('returns null for a missing logo', async () => {
    expect(await getLogo(memStore(), 'logos/NOPE')).toBeNull()
  })
  it('rejects non-espncdn hosts without fetching', async () => {
    let called = false
    const f = (async () => { called = true; return new Response('x') }) as unknown as typeof fetch
    await rejectsInvalid(storeLogo(memStore(), 'SEA', 'https://evil.example.com/a.png', f))
    await rejectsInvalid(storeLogo(memStore(), 'SEA', 'http://a.espncdn.com/a.png', f))
    await rejectsInvalid(storeLogo(memStore(), 'SEA', 'https://a.espncdn.com.evil.com/a.png', f))
    expect(called).toBe(false)
  })
  it('rejects non-image content types', async () => {
    await rejectsInvalid(storeLogo(memStore(), 'SEA', url, img(new Uint8Array([1]), 'text/html')))
  })
  it('rejects oversized images', async () => {
    await rejectsInvalid(storeLogo(memStore(), 'SEA', url, img(new Uint8Array(1_000_001))))
  })
})
