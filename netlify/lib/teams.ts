import { GameError } from './errors'

/** The slice of a `@netlify/blobs` store this module uses (`getStore('logos')` satisfies it). */
export interface BlobStore {
  set(key: string, data: ArrayBuffer, options?: { metadata?: Record<string, unknown> }): Promise<unknown>
  getWithMetadata(
    key: string,
    options: { type: 'arrayBuffer' },
  ): Promise<{ data: ArrayBuffer; metadata: Record<string, unknown> } | null>
}

export type TeamInfo = {
  key: string
  name: string
  abbr: string
  color: string
  color2: string
  logoUrl: string | null
}

const TEAMS_URL = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams'
const LOGO_HOST = 'a.espncdn.com'
const MAX_LOGO_BYTES = 1_000_000
const FALLBACK_COLOR = '#444444'

const hex = (c: unknown): string => (typeof c === 'string' && /^[0-9a-f]{6}$/i.test(c) ? '#' + c.toLowerCase() : FALLBACK_COLOR)

export async function listNflTeams(fetchFn: typeof fetch = fetch): Promise<TeamInfo[]> {
  const res = await fetchFn(TEAMS_URL, { signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`ESPN teams request failed: ${res.status}`)
  const body = (await res.json()) as any
  const entries: any[] = body?.sports?.[0]?.leagues?.[0]?.teams ?? []
  return entries
    .map((e) => e.team)
    .filter((t) => t && t.isActive !== false && t.abbreviation)
    .map((t): TeamInfo => {
      const color = hex(t.color)
      const logo = (t.logos ?? []).find((l: any) => Array.isArray(l.rel) && l.rel.includes('default'))
      return {
        key: String(t.abbreviation).toUpperCase(),
        name: t.shortDisplayName ?? t.displayName ?? t.abbreviation,
        abbr: String(t.abbreviation).toUpperCase(),
        color,
        color2: t.alternateColor ? hex(t.alternateColor) : color,
        logoUrl: logo?.href ?? null,
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

export async function storeLogo(
  blobs: BlobStore,
  key: string,
  url: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new GameError('INVALID', 'bad logo url') }
  if (parsed.protocol !== 'https:' || parsed.hostname !== LOGO_HOST) throw new GameError('INVALID', 'logo host not allowed')
  const res = await fetchFn(url, { signal: AbortSignal.timeout(10_000), redirect: 'error' })
  if (!res.ok) throw new GameError('INVALID', 'logo download failed')
  const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (!contentType.startsWith('image/')) throw new GameError('INVALID', 'logo is not an image')
  const bytes = await res.arrayBuffer()
  if (bytes.byteLength > MAX_LOGO_BYTES) throw new GameError('INVALID', 'logo too large')
  const logoKey = `logos/${key}`
  await blobs.set(logoKey, bytes, { metadata: { contentType } })
  return logoKey
}

export async function getLogo(
  blobs: BlobStore,
  logoKey: string,
): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  const r = await blobs.getWithMetadata(logoKey, { type: 'arrayBuffer' })
  if (!r) return null
  const ct = r.metadata?.contentType
  return { bytes: new Uint8Array(r.data), contentType: typeof ct === 'string' ? ct : 'application/octet-stream' }
}
