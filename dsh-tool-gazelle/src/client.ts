/**
 * `GazelleClient`: a read-only, rate-limited, transparently persisted client
 * for standard Gazelle JSON APIs (`ajax.php`).
 *
 * - Authenticates via the `Authorization` header (`token <key>` or raw `<key>`),
 *   never via URL query parameters.
 * - Rejects HTTP redirects so the API key is never replayed to another origin.
 * - Routes every outbound request through a conservative sliding-window +
 *   minimum-spacing rate limiter.
 * - Persists every fetched artist, tag, collaborator role edge, and similarity
 *   edge into a transparent SQLite graph store (`GazelleGraphStore`), so the
 *   music graph grows organically across sessions without exposing local-vs-
 *   remote details to the agent.
 * - Supports optional read-only credential fallback from a local Prowlarr
 *   SQLite database when `GAZELLE_API_KEY` is not set directly.
 *
 * @module dsh-tool-gazelle/client
 */

import { DEFAULT_GRAPH_TTL_MS, GazelleGraphStore } from './graph-store.ts'
import type { StoredArtistRecord } from './graph-store.ts'
import { resolveFromProwlarrDb } from './prowlarr-db.ts'
import { GazelleRateLimiter, parseRetryAfterMs } from './rate-limit.ts'
import { GAZELLE_ROLE_NAMES } from './types.ts'
import type {
  GazelleArtist,
  GazelleArtistRequest,
  GazelleArtistSelector,
  GazelleArtistStats,
  GazelleAuthScheme,
  GazelleBrowseGroup,
  GazelleBrowseRequest,
  GazelleBrowseResult,
  GazelleBrowseSort,
  GazelleCollaborator,
  GazelleConnectionResult,
  GazelleConnectRequest,
  GazelleErrorCode,
  GazelleGraphRequest,
  GazelleGraphResult,
  GazelleReleaseGroup,
  GazelleReleaseTypeFilter,
  GazelleRoleName,
  GazelleSimilarArtist,
  GazelleTagCount,
  GazelleWireArtist,
  GazelleWireBrowseItem,
  GazelleWireBrowseResponse,
  GazelleWireEnvelope,
  GazelleWireReleaseGroup,
  GazelleWireRoleArtist,
  GazelleWireSimilarItem,
} from './types.ts'

/** Attribution header sent on every request. Bump with the package version. */
const USER_AGENT = 'dsh-tool-gazelle/0.1.0'

/** Placeholder substituted for any occurrence of the API key in model-facing text. */
export const REDACTED = '[REDACTED]'

export const DEFAULT_RATE_LIMIT_REQUESTS = 5
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 10_000
export const DEFAULT_MIN_SPACING_MS = 250
export const DEFAULT_RELEASE_LIMIT = 25
export const DEFAULT_COLLABORATOR_LIMIT = 25
export const DEFAULT_GRAPH_DEPTH = 2
export const MAX_GRAPH_DEPTH = 4
export const DEFAULT_DISCOVERY_LIMIT = 15
export const MAX_DISCOVERY_LIMIT = 30
export const DEFAULT_BROWSE_LIMIT = 15
export const MAX_BROWSE_LIMIT = 50
export const DEFAULT_BROWSE_SORT: GazelleBrowseSort = 'snatched'
export const DEFAULT_MAX_NEW_FETCHES = 8
export const MAX_NEW_FETCHES = 15
export const MAX_BIO_CHARS = 600
const STORE_RELEASE_CAP = 200
const STORE_COLLAB_CAP = 100

/** Standard Gazelle release type IDs. */
const RELEASE_TYPE_NAMES: Record<number, string> = {
  1: 'Album',
  3: 'Soundtrack',
  5: 'EP',
  6: 'Anthology',
  7: 'Compilation',
  9: 'Single',
  11: 'Live album',
  13: 'Remix',
  14: 'Bootleg',
  15: 'Interview',
  16: 'Mixtape',
  17: 'Demo',
  18: 'Concert Recording',
  19: 'DJ Mix',
  21: 'Unknown',
}

/** Human-readable release type filter → Gazelle numeric `releasetype` parameter. */
const RELEASE_TYPE_IDS: Record<GazelleReleaseTypeFilter, number> = {
  album: 1,
  soundtrack: 3,
  ep: 5,
  anthology: 6,
  compilation: 7,
  single: 9,
  live: 11,
  remix: 13,
  bootleg: 14,
  mixtape: 16,
  demo: 17,
  dj_mix: 19,
}

/** Legacy Gazelle numeric role map (`extendedArtists` keys `1..8`) + named keys. */
const LEGACY_ROLE_MAP: Record<string, GazelleRoleName> = {
  '1': 'main',
  '2': 'guest',
  '3': 'remixer',
  '4': 'composer',
  '5': 'conductor',
  '6': 'dj',
  '7': 'producer',
  '8': 'arranger',
  artists: 'main',
  main: 'main',
  with: 'guest',
  guest: 'guest',
  remixedBy: 'remixer',
  remixer: 'remixer',
  composers: 'composer',
  composer: 'composer',
  conductor: 'conductor',
  dj: 'dj',
  producer: 'producer',
  arranger: 'arranger',
}

const ROLE_ORDER = new Map<GazelleRoleName, number>(GAZELLE_ROLE_NAMES.map((r, i) => [r, i]))

/** A classified Gazelle failure. `message` never contains the API key. */
export class GazelleError extends Error {
  constructor(message: string, readonly code: GazelleErrorCode, options?: { cause?: unknown; status?: number; retryAfterMs?: number }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'GazelleError'
    if (options?.status !== undefined) this.status = options.status
    if (options?.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs
  }

  /** HTTP status, when the failure came from an HTTP response. */
  readonly status?: number
  /** Suggested backoff duration in milliseconds on rate-limit errors. */
  readonly retryAfterMs?: number
}

/** Resolved options for {@link GazelleClient}. */
export interface GazelleClientOptions {
  /** Base origin (plus optional subpath) of the Gazelle instance. */
  baseUrl: string
  /** Gazelle API key. */
  apiKey: string
  /** Authorization header format (`'token'` → `token <key>`, `'raw'` → `<key>`). */
  authScheme?: GazelleAuthScheme
  /** Per-request timeout in milliseconds. */
  timeoutMs: number
  /** Optional path to local Prowlarr SQLite DB for read-only key fallback. */
  prowlarrDbPath?: string
  /** Optional Prowlarr indexer name/implementation selector for DB fallback. */
  prowlarrIndexerName?: string
  /** Path to persistent SQLite music graph DB (empty = in-memory `:memory:`). */
  graphDbPath?: string
  /** Freshness window in ms before a stored node is lazily re-fetched (default 7 days). */
  graphTtlMs?: number
  /** Max outbound requests per sliding window (default 5). */
  rateLimitRequests?: number
  /** Rate-limit sliding window duration in ms (default 10_000). */
  rateLimitWindowMs?: number
  /** Minimum spacing between outbound requests in ms (default 250). */
  minSpacingMs?: number
  /** Injectable rate limiter for tests. */
  rateLimiter?: GazelleRateLimiter
  /** Injectable graph store for tests. */
  graphStore?: GazelleGraphStore
  /** Injectable clock for freshness timestamps in tests. */
  now?: () => number
}

/** Replace every literal occurrence of the API key in free text. */
export function redactText(text: string, apiKey: string): string {
  return apiKey.length > 0 ? text.split(apiKey).join(REDACTED) : text
}

/**
 * Parse a user/model artist string into a structured selector.
 *
 * Uses `id:<number>` to target a specific numeric Gazelle artist ID so numeric
 * artist names (e.g. `"2814"`, `"311"`) always resolve cleanly as names.
 */
export function parseArtistSelector(raw: string): GazelleArtistSelector {
  const trimmed = raw.trim()
  if (trimmed === '') {
    throw new GazelleError('Artist name or id:<number> must not be empty', 'GAZELLE_INVALID_REQUEST')
  }
  const idMatch = /^id:(\d+)$/i.exec(trimmed)
  if (idMatch !== null) {
    const id = Number(idMatch[1])
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new GazelleError(`Invalid artist ID selector: "${trimmed}"`, 'GAZELLE_INVALID_REQUEST')
    }
    return { artistId: id }
  }
  return { artistName: trimmed }
}

/** Decode common HTML entities emitted by Gazelle PHP JSON serializers. */
export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

/** Strip BBCode and HTML tags from artist bios and bound length for model context. */
export function stripMarkup(input: string | null | undefined, maxChars = MAX_BIO_CHARS): string | undefined {
  if (typeof input !== 'string' || input.trim() === '') return undefined
  const cleaned = decodeHtmlEntities(
    input
      .replace(/\[(?:img|hide|spoiler)[^\]]*\][\s\S]*?\[\/(?:img|hide|spoiler)\]/gi, ' ')
      .replace(/\[\/?[a-z*]+(?:=[^\]]*)?\]/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (cleaned === '') return undefined
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function toInt(value: number | string | null | undefined): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined
  }
  return undefined
}

function toNonNegInt(value: number | string | null | undefined, fallback = 0): number {
  const n = toInt(value)
  return n !== undefined && n >= 0 ? n : fallback
}

function cleanText(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const decoded = decodeHtmlEntities(value).trim()
  return decoded !== '' ? decoded : undefined
}

/** Normalize a list of Gazelle similar-artist records (camelCase or snake_case). */
export function mapSimilarArtists(raw: readonly GazelleWireSimilarItem[] | null | undefined, limit?: number): GazelleSimilarArtist[] {
  if (!Array.isArray(raw)) return []
  const byId = new Map<number, GazelleSimilarArtist>()
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const artistId = toInt(item.artistId ?? item.artist_id ?? item.id)
    const name = cleanText(item.name)
    if (artistId === undefined || artistId <= 0 || name === undefined) continue
    const score = toInt(item.score) ?? 0
    const similarId = toInt(item.similarId ?? item.similar_id)
    const existing = byId.get(artistId)
    if (existing === undefined || score > existing.score) {
      byId.set(artistId, {
        artistId,
        name,
        score,
        ...similarId !== undefined && similarId > 0 ? { similarId } : {},
      })
    }
  }
  const sorted = [...byId.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
  return limit !== undefined ? sorted.slice(0, Math.max(0, limit)) : sorted
}

/** Extract role-grouped artist entries from a Gazelle release group. */
function extractGroupRoles(group: GazelleWireReleaseGroup): Map<GazelleRoleName, Array<{ id: number; name: string }>> {
  const roles = new Map<GazelleRoleName, Array<{ id: number; name: string }>>()
  const pushRole = (role: GazelleRoleName, entries: GazelleWireRoleArtist[] | null | undefined) => {
    if (!Array.isArray(entries)) return
    let bucket = roles.get(role)
    for (const entry of entries) {
      const id = toInt(entry?.id)
      const name = cleanText(entry?.name)
      if (id === undefined || id <= 0 || name === undefined) continue
      if (bucket === undefined) {
        bucket = []
        roles.set(role, bucket)
      }
      if (!bucket.some(existing => existing.id === id)) {
        bucket.push({ id, name })
      }
    }
  }

  if (group.extendedArtists !== null && group.extendedArtists !== undefined && typeof group.extendedArtists === 'object') {
    for (const [rawKey, entries] of Object.entries(group.extendedArtists)) {
      const role = LEGACY_ROLE_MAP[rawKey]
      if (role !== undefined) pushRole(role, entries)
    }
  }
  if (!roles.has('main') && Array.isArray(group.artists)) {
    pushRole('main', group.artists)
  }
  return roles
}

/** Validate Gazelle `year` filter syntax: `YYYY`, `YYYY-YYYY`, `-YYYY`, or `YYYY-`. */
export function normalizeYearFilter(raw: string): string {
  const trimmed = raw.trim()
  if (/^\d{4}$/.test(trimmed) || /^\d{4}-\d{4}$/.test(trimmed) || /^-\d{4}$/.test(trimmed) || /^\d{4}-$/.test(trimmed)) {
    return trimmed
  }
  throw new GazelleError(
    `Invalid year filter "${trimmed}": use YYYY (e.g. "2026") or a range like "1995-2000", "-2000", or "2020-"`,
    'GAZELLE_INVALID_REQUEST',
  )
}

/** Normalize grouped results returned by `ajax.php?action=browse`. */
export function mapBrowseItem(item: GazelleWireBrowseItem): {
  group: GazelleBrowseGroup
  observedArtists: Array<{ artistId: number; name: string; tags: string[] }>
} | undefined {
  const groupId = toInt(item?.groupId)
  const groupName = cleanText(item?.groupName)
  if (groupId === undefined || groupId <= 0 || groupName === undefined) return undefined

  const tags = Array.isArray(item.tags)
    ? item.tags.map(cleanText).filter((t): t is string => t !== undefined)
    : []
  const groupYear = toInt(item.groupYear)
  const releaseType = typeof item.releaseType === 'number'
    ? (RELEASE_TYPE_NAMES[item.releaseType] ?? `Type ${item.releaseType}`)
    : (cleanText(item.releaseType) ?? 'Release')

  const formats = new Set<string>()
  const artistMap = new Map<number, string>()
  const torrents = Array.isArray(item.torrents) ? item.torrents : []
  let torrentSeeders = 0
  let torrentSnatches = 0

  for (const t of torrents) {
    const fmt = cleanText(t?.format)
    if (fmt !== undefined) formats.add(fmt)
    torrentSeeders += toNonNegInt(t?.seeders, 0)
    torrentSnatches += toNonNegInt(t?.snatches, 0)
    for (const a of t?.artists ?? []) {
      const id = toInt(a?.id)
      const name = cleanText(a?.name)
      if (id !== undefined && id > 0 && name !== undefined) artistMap.set(id, name)
    }
  }

  const artist = cleanText(item.artist) ?? ([...artistMap.values()].join(', ') || 'Various Artists')
  const seeders = toInt(item.totalSeeders) ?? toInt(item.seeders) ?? torrentSeeders
  const snatches = toInt(item.totalSnatched) ?? toInt(item.snatches) ?? torrentSnatches

  const observedArtists = [...artistMap.entries()].map(([artistId, name]) => ({ artistId, name, tags }))

  return {
    group: {
      groupId,
      groupName,
      artist,
      artistIds: [...artistMap.keys()],
      ...groupYear !== undefined && groupYear > 0 ? { groupYear } : {},
      releaseType,
      tags,
      formats: [...formats].sort(),
      torrentCount: torrents.length,
      seeders: Math.max(0, seeders),
      snatches: Math.max(0, snatches),
    },
    observedArtists,
  }
}

/**
 * Normalize a raw `action=artist` payload into a role-aware artist ontology
 * object suitable for persistence and LLM reasoning.
 */
export function mapArtist(
  wire: GazelleWireArtist,
  options: { releaseLimit?: number; collaboratorLimit?: number } = {},
): GazelleArtist | undefined {
  const artistId = toInt(wire?.id)
  const name = cleanText(wire?.name)
  if (artistId === undefined || artistId <= 0 || name === undefined) return undefined

  const releaseLimit = options.releaseLimit ?? DEFAULT_RELEASE_LIMIT
  const collaboratorLimit = options.collaboratorLimit ?? DEFAULT_COLLABORATOR_LIMIT

  const tags: GazelleTagCount[] = []
  if (Array.isArray(wire.tags)) {
    for (const rawTag of wire.tags) {
      const tagName = cleanText(rawTag?.name)
      if (tagName === undefined) continue
      tags.push({ name: tagName, count: toNonNegInt(rawTag?.count, 1) })
    }
  }
  tags.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))

  const collabMap = new Map<number, { artistId: number; name: string; roles: Set<GazelleRoleName>; groups: Map<number, string> }>()
  const releases: GazelleReleaseGroup[] = []

  for (const rawGroup of wire.torrentgroup ?? []) {
    const groupId = toInt(rawGroup?.groupId)
    const groupName = cleanText(rawGroup?.groupName)
    if (groupId === undefined || groupId <= 0 || groupName === undefined) continue

    const groupRoles = extractGroupRoles(rawGroup)
    const artistRoles: GazelleRoleName[] = []

    for (const [role, members] of groupRoles.entries()) {
      for (const member of members) {
        if (member.id === artistId) {
          if (!artistRoles.includes(role)) artistRoles.push(role)
        } else {
          let collab = collabMap.get(member.id)
          if (collab === undefined) {
            collab = { artistId: member.id, name: member.name, roles: new Set(), groups: new Map() }
            collabMap.set(member.id, collab)
          }
          collab.roles.add(role)
          collab.groups.set(groupId, groupName)
        }
      }
    }
    artistRoles.sort((a, b) => (ROLE_ORDER.get(a) ?? 99) - (ROLE_ORDER.get(b) ?? 99))

    const mainArtists = (groupRoles.get('main') ?? []).map(m => m.name)
    const releaseType = toInt(rawGroup.releaseType) ?? 21
    const releaseTypeName = RELEASE_TYPE_NAMES[releaseType] ?? `Type ${releaseType}`
    const groupYear = toInt(rawGroup.groupYear)
    const groupTags = Array.isArray(rawGroup.tags)
      ? rawGroup.tags.map(cleanText).filter((t): t is string => t !== undefined)
      : []

    const formats = new Set<string>()
    let seeders = 0
    let snatches = 0
    const torrents = Array.isArray(rawGroup.torrent) ? rawGroup.torrent : []
    for (const t of torrents) {
      const format = cleanText(t?.format)
      if (format !== undefined) formats.add(format)
      seeders += toNonNegInt(t?.seeders, 0)
      snatches += toNonNegInt(t?.snatched, 0)
    }

    releases.push({
      groupId,
      groupName,
      ...groupYear !== undefined && groupYear > 0 ? { groupYear } : {},
      releaseType,
      releaseTypeName,
      tags: groupTags,
      artistRoles,
      mainArtists,
      torrentCount: torrents.length,
      formats: [...formats].sort(),
      seeders,
      snatches,
    })
  }

  releases.sort((a, b) => (b.groupYear ?? 0) - (a.groupYear ?? 0) || b.snatches - a.snatches || a.groupName.localeCompare(b.groupName))

  const collaborators: GazelleCollaborator[] = [...collabMap.values()]
    .map(c => ({
      artistId: c.artistId,
      name: c.name,
      roles: [...c.roles].sort((a, b) => (ROLE_ORDER.get(a) ?? 99) - (ROLE_ORDER.get(b) ?? 99)),
      sharedGroups: c.groups.size,
      sampleGroups: [...c.groups.values()].slice(0, 3),
    }))
    .sort((a, b) => b.sharedGroups - a.sharedGroups || a.name.localeCompare(b.name))
    .slice(0, Math.max(0, collaboratorLimit))

  const rawStats = wire.statistics ?? {}
  const statistics: GazelleArtistStats = {
    numGroups: toNonNegInt(rawStats.numGroups, releases.length),
    numTorrents: toNonNegInt(rawStats.numTorrents, 0),
    numSeeders: toNonNegInt(rawStats.numSeeders, 0),
    numLeechers: toNonNegInt(rawStats.numLeechers, 0),
    numSnatches: toNonNegInt(rawStats.numSnatches, 0),
    numRequests: toNonNegInt(rawStats.numRequests, 0),
  }

  const image = cleanText(wire.image)
  const bio = stripMarkup(wire.bodyBbcode ?? wire.body)
  const boundedReleases = releases.slice(0, Math.max(0, releaseLimit))

  return {
    artistId,
    name,
    vanityHouse: wire.vanityHouse === true || wire.vanityHouse === 1,
    ...image !== undefined ? { image } : {},
    ...bio !== undefined ? { bio } : {},
    tags,
    similarArtists: mapSimilarArtists(wire.similarArtists),
    statistics,
    collaborators,
    releases: boundedReleases,
    totalReleases: releases.length,
    releasesTruncated: releases.length > boundedReleases.length,
  }
}

/** Read-only, rate-limited, transparently persisted Gazelle JSON API client. */
export class GazelleClient {
  private readonly rateLimiter: GazelleRateLimiter
  private readonly store: GazelleGraphStore
  private readonly ownsStore: boolean
  private readonly authScheme: GazelleAuthScheme
  private cachedDbCreds: { baseUrl: string; apiKey: string } | undefined

  constructor(private readonly options: GazelleClientOptions) {
    this.authScheme = options.authScheme ?? 'token'
    this.rateLimiter = options.rateLimiter ?? new GazelleRateLimiter({
      maxRequests: options.rateLimitRequests ?? DEFAULT_RATE_LIMIT_REQUESTS,
      windowMs: options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS,
      minSpacingMs: options.minSpacingMs ?? DEFAULT_MIN_SPACING_MS,
      ...options.now !== undefined ? { now: options.now } : {},
    })
    if (options.graphStore !== undefined) {
      this.store = options.graphStore
      this.ownsStore = false
    } else {
      this.store = new GazelleGraphStore({
        ...options.graphDbPath !== undefined ? { dbPath: options.graphDbPath } : {},
        ttlMs: options.graphTtlMs ?? DEFAULT_GRAPH_TTL_MS,
        ...options.now !== undefined ? { now: options.now } : {},
      })
      this.ownsStore = true
    }
  }

  /** Close the underlying SQLite handle if owned by this client. */
  close(): void {
    if (this.ownsStore) this.store.close()
  }

  /** Resolve effective `(baseUrl, apiKey)` from explicit config or optional Prowlarr DB fallback. */
  private resolveCredentials(): { baseUrl: string; apiKey: string } | undefined {
    const directUrl = this.options.baseUrl.trim()
    const directKey = this.options.apiKey.trim()
    if (directKey !== '' && directUrl !== '' && URL.canParse(directUrl)) {
      return { baseUrl: directUrl, apiKey: directKey }
    }
    if (this.cachedDbCreds !== undefined) return this.cachedDbCreds
    if (this.options.prowlarrDbPath !== undefined && this.options.prowlarrDbPath.trim() !== '') {
      const fromDb = resolveFromProwlarrDb({
        dbPath: this.options.prowlarrDbPath,
        ...this.options.prowlarrIndexerName !== undefined ? { indexerName: this.options.prowlarrIndexerName } : {},
        ...directUrl !== '' ? { baseUrl: directUrl } : {},
      })
      if (fromDb !== undefined) {
        this.cachedDbCreds = { baseUrl: fromDb.baseUrl, apiKey: fromDb.apiKey }
        return this.cachedDbCreds
      }
    }
    return undefined
  }

  /** Whether the client has enough configuration to issue remote requests. */
  configured(): boolean {
    return this.resolveCredentials() !== undefined
  }

  /**
   * Fetch and normalize an artist ontology, transparently reading through the
   * persistent SQLite graph store.
   */
  async getArtist(request: GazelleArtistRequest, signal?: AbortSignal): Promise<GazelleArtist> {
    const selector: GazelleArtistSelector = request.artistId !== undefined
      ? { artistId: request.artistId }
      : { artistName: (request.artistName ?? '').trim() }
    const record = await this.ensureArtist(selector, signal)
    return this.store.assembleArtist(record, {
      ...request.releasesOnly !== undefined ? { releasesOnly: request.releasesOnly } : {},
      releaseLimit: request.releaseLimit ?? DEFAULT_RELEASE_LIMIT,
      collaboratorLimit: request.collaboratorLimit ?? DEFAULT_COLLABORATOR_LIMIT,
    })
  }

  /**
   * Explore clusters and multi-hop / multi-seed recommendations.
   *
   * Transparently reads from SQLite first, lazily expands only unseen or stale
   * top neighbors up to a conservative per-call fetch budget, writes everything
   * back to SQLite, and ranks recommendations across the entire accumulated
   * neighborhood.
   */
  async exploreGraph(request: GazelleGraphRequest, signal?: AbortSignal): Promise<GazelleGraphResult> {
    if (request.seeds.length === 0) {
      throw new GazelleError('Provide at least one seed artist', 'GAZELLE_INVALID_REQUEST')
    }
    const depth = Math.min(Math.max(2, request.depth ?? DEFAULT_GRAPH_DEPTH), MAX_GRAPH_DEPTH)
    const limit = Math.min(Math.max(1, request.limit ?? DEFAULT_DISCOVERY_LIMIT), MAX_DISCOVERY_LIMIT)
    const maxNewFetches = Math.min(Math.max(0, request.maxNewFetches ?? DEFAULT_MAX_NEW_FETCHES), MAX_NEW_FETCHES)

    // 1. Ensure all seed artists are present & fresh in SQLite.
    const resolvedSeeds: Array<{ artistId: number; name: string }> = []
    const seenSeedIds = new Set<number>()
    for (const sel of request.seeds) {
      const rec = await this.ensureArtist(sel, signal)
      if (!seenSeedIds.has(rec.artistId)) {
        seenSeedIds.add(rec.artistId)
        resolvedSeeds.push({ artistId: rec.artistId, name: rec.name })
      }
    }

    // 2. Round-robin expand unseen/stale top 1-hop neighbors across seeds within budget.
    const queues = resolvedSeeds.map(s => this.store.getSimilarNeighbors(s.artistId, 12))
    let fetchesUsed = 0
    const expandedIds = new Set<number>()

    outer: for (let rank = 0; rank < 12; rank++) {
      for (const queue of queues) {
        if (fetchesUsed >= maxNewFetches) break outer
        const candidate = queue[rank]
        if (candidate === undefined || seenSeedIds.has(candidate.artistId) || expandedIds.has(candidate.artistId)) continue
        expandedIds.add(candidate.artistId)
        const didFetch = await this.ensureSimilarBestEffort(candidate.artistId, candidate.name, signal)
        if (didFetch) fetchesUsed += 1
      }
    }

    // 3. Query accumulated SQLite graph for clusters (single-seed) and ranked discovery.
    const { clusters, neighborEdgesCount } = resolvedSeeds.length === 1
      ? this.store.computeEgoClusters(resolvedSeeds[0]!.artistId, 15)
      : { clusters: [], neighborEdgesCount: 0 }

    const recommendations = this.store.discover({
      seeds: resolvedSeeds,
      depth,
      ...request.tags !== undefined ? { tags: request.tags } : {},
      limit,
    })

    return {
      seeds: resolvedSeeds,
      depth,
      tagFilter: (request.tags ?? []).map(t => t.trim().toLowerCase()).filter(t => t !== ''),
      clusters,
      recommendations,
      neighborEdgesCount,
    }
  }

  /**
   * Find the shortest similarity or collaborator path between two artists,
   * lazily expanding a bounded bidirectional frontier when needed.
   */
  async connectArtists(request: GazelleConnectRequest, signal?: AbortSignal): Promise<GazelleConnectionResult> {
    const maxDepth = Math.min(Math.max(1, request.maxDepth ?? 4), 6)
    const maxNewFetches = Math.min(Math.max(0, request.maxNewFetches ?? DEFAULT_MAX_NEW_FETCHES), MAX_NEW_FETCHES)

    const fromRec = await this.ensureArtist(request.from, signal)
    const toRec = await this.ensureArtist(request.to, signal)

    const fromTags = new Set(this.store.getArtistTags(fromRec.artistId))
    const sharedTags = this.store.getArtistTags(toRec.artistId).filter(t => fromTags.has(t)).slice(0, 10)

    const fromCollabs = new Set(this.store.getCollaborators(fromRec.artistId).map(c => c.artistId))
    const sharedCollaborators = this.store
      .getCollaborators(toRec.artistId)
      .filter(c => fromCollabs.has(c.artistId))
      .map(c => c.name)
      .slice(0, 10)

    let path = this.store.findShortestPath(fromRec.artistId, toRec.artistId, maxDepth)

    // If not yet connected in the accumulated graph, expand a bounded bidirectional 1-hop frontier.
    if (path === undefined && maxNewFetches > 0) {
      const fromNeighbors = this.store.getSimilarNeighbors(fromRec.artistId, 6)
      const toNeighbors = this.store.getSimilarNeighbors(toRec.artistId, 6)
      const tried = new Set<number>([fromRec.artistId, toRec.artistId])
      let fetchesUsed = 0

      for (let i = 0; i < 6 && fetchesUsed < maxNewFetches; i++) {
        for (const list of [fromNeighbors, toNeighbors]) {
          if (fetchesUsed >= maxNewFetches) break
          const item = list[i]
          if (item === undefined || tried.has(item.artistId)) continue
          tried.add(item.artistId)
          const didFetch = await this.ensureSimilarBestEffort(item.artistId, item.name, signal)
          if (didFetch) fetchesUsed += 1
        }
        path = this.store.findShortestPath(fromRec.artistId, toRec.artistId, maxDepth)
        if (path !== undefined) break
      }
    }

    return {
      from: { artistId: fromRec.artistId, name: fromRec.name },
      to: { artistId: toRec.artistId, name: toRec.name },
      connected: path !== undefined,
      ...path !== undefined ? { hops: path.length } : {},
      path: path ?? [],
      sharedTags,
      sharedCollaborators,
    }
  }

  /**
   * Structured server-side music discovery (`ajax.php?action=browse`) with
   * predicate pushdown: `year` (exact or range), `taglist`, `releasetype`,
   * `order_by` (`snatched`, `seeders`, `time`, `year`, `random`), and optional
   * text `query`. Organically seeds observed artists and tags into SQLite.
   */
  async browseReleases(request: GazelleBrowseRequest, signal?: AbortSignal): Promise<GazelleBrowseResult> {
    const sort: GazelleBrowseSort = request.sort ?? DEFAULT_BROWSE_SORT
    const page = Math.max(1, Math.trunc(request.page ?? 1))
    const limit = Math.min(Math.max(1, request.limit ?? DEFAULT_BROWSE_LIMIT), MAX_BROWSE_LIMIT)
    const query = request.query?.trim() ?? ''
    const year = request.year !== undefined && request.year.trim() !== ''
      ? normalizeYearFilter(request.year)
      : undefined
    const tags = (request.tags ?? []).map(t => t.trim().toLowerCase()).filter(t => t !== '')

    if (query === '' && year === undefined && tags.length === 0 && request.releaseType === undefined && request.sort === undefined) {
      throw new GazelleError(
        'Provide at least one filter (year, tags, releaseType, query, or sort) to browse releases',
        'GAZELLE_INVALID_REQUEST',
      )
    }

    const params = new URLSearchParams({
      action: 'browse',
      group_results: '1',
      'filter_cat[1]': '1',
      order_by: sort,
      order_way: 'desc',
      page: String(page),
    })
    if (query !== '') params.set('searchstr', query)
    if (year !== undefined) params.set('year', year)
    if (request.releaseType !== undefined) {
      params.set('releasetype', String(RELEASE_TYPE_IDS[request.releaseType]))
    }
    if (tags.length > 0) {
      params.set('taglist', tags.join(','))
      params.set('tags_type', '1')
    }

    const response = await this.ajaxGet(params, signal)
    if (response === null || typeof response !== 'object' || Array.isArray(response)) {
      throw new GazelleError('Gazelle returned an invalid browse response', 'GAZELLE_BAD_RESPONSE')
    }
    const wire = response as GazelleWireBrowseResponse
    const results: GazelleBrowseGroup[] = []
    const observed: Array<{ artistId: number; name: string; tags: string[] }> = []

    for (const item of wire.results ?? []) {
      const mapped = mapBrowseItem(item)
      if (mapped === undefined) continue
      results.push(mapped.group)
      observed.push(...mapped.observedArtists)
    }

    // Quietly enrich SQLite artist/tag index from browse observations.
    if (observed.length > 0) {
      this.store.observeBrowseArtists(observed)
    }

    return {
      currentPage: toNonNegInt(wire.currentPage, page) || page,
      pages: toNonNegInt(wire.pages, results.length > 0 ? page : 0),
      results: results.slice(0, limit),
      filters: {
        ...query !== '' ? { query } : {},
        ...year !== undefined ? { year } : {},
        ...request.releaseType !== undefined ? { releaseType: request.releaseType } : {},
        tags,
        sort,
      },
    }
  }

  private async ensureArtist(selector: GazelleArtistSelector, signal?: AbortSignal): Promise<StoredArtistRecord> {
    const existing = 'artistId' in selector
      ? this.store.getArtistById(selector.artistId)
      : this.store.getArtistByName(selector.artistName)

    if (existing !== undefined && this.store.isFresh(existing.artistFetchedAt)) {
      return existing
    }

    const params = new URLSearchParams({ action: 'artist' })
    if ('artistId' in selector) {
      if (!Number.isInteger(selector.artistId) || selector.artistId < 1) {
        throw new GazelleError('artistId must be a positive integer', 'GAZELLE_INVALID_REQUEST')
      }
      params.set('id', String(selector.artistId))
    } else {
      const name = selector.artistName.trim()
      if (name === '') throw new GazelleError('Artist name must not be empty', 'GAZELLE_INVALID_REQUEST')
      params.set('artistname', name)
    }

    const response = await this.ajaxGet(params, signal)
    if (response === null || typeof response !== 'object' || Array.isArray(response)) {
      throw new GazelleError('Gazelle returned an invalid artist response', 'GAZELLE_BAD_RESPONSE')
    }
    const mapped = mapArtist(response as GazelleWireArtist, {
      releaseLimit: STORE_RELEASE_CAP,
      collaboratorLimit: STORE_COLLAB_CAP,
    })
    if (mapped === undefined) {
      throw new GazelleError('Gazelle returned an artist payload without a valid id/name', 'GAZELLE_BAD_RESPONSE')
    }
    this.store.saveArtist(mapped)
    return this.store.getArtistById(mapped.artistId)!
  }

  /** Lazily ensure an artist's 1-hop similarity neighborhood is fresh; returns true iff a remote call was made. */
  private async ensureSimilarBestEffort(artistId: number, artistName: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted === true) {
      throw new GazelleError('Gazelle request aborted', 'GAZELLE_ABORTED', { cause: signal.reason })
    }
    const existing = this.store.getArtistById(artistId)
    if (existing !== undefined && this.store.isFresh(existing.similarFetchedAt)) {
      return false
    }
    try {
      const params = new URLSearchParams({
        action: 'similar_artists',
        id: String(artistId),
        limit: '50',
      })
      const response = await this.ajaxGet(params, signal)
      if (Array.isArray(response)) {
        const list = mapSimilarArtists(response as GazelleWireSimilarItem[])
        this.store.saveSimilarArtists(artistId, list, artistName)
      }
      return true
    } catch (error: unknown) {
      if (error instanceof GazelleError && (
        error.code === 'GAZELLE_ABORTED'
        || error.code === 'GAZELLE_UNAUTHORIZED'
        || error.code === 'GAZELLE_RATE_LIMITED'
      )) {
        throw error
      }
      // Best-effort neighbor expansion: skip transient single-neighbor misses.
      return true
    }
  }

  /** One rate-limited, authenticated GET against `ajax.php`. */
  private async ajaxGet(params: URLSearchParams, signal?: AbortSignal): Promise<unknown> {
    const creds = this.resolveCredentials()
    if (creds === undefined) {
      throw new GazelleError(
        'Gazelle is not configured: set `baseUrl` / `apiKey` (or GAZELLE_BASE_URL / GAZELLE_API_KEY, or point prowlarrDbPath + prowlarrIndexerName at a configured indexer)',
        'GAZELLE_NOT_CONFIGURED',
      )
    }

    const { baseUrl, apiKey } = creds
    const url = new URL(`${baseUrl.replace(/\/+$/, '')}/ajax.php`)
    url.search = params.toString()

    const timeout = AbortSignal.timeout(this.options.timeoutMs)
    const combined = signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout
    const classifyAbort = (error: unknown): GazelleError | undefined => {
      if (signal?.aborted === true) return new GazelleError('Gazelle request aborted', 'GAZELLE_ABORTED', { cause: error })
      if (timeout.aborted) {
        return new GazelleError(`Gazelle request timed out after ${this.options.timeoutMs}ms`, 'GAZELLE_TIMEOUT', { cause: error })
      }
      return undefined
    }

    try {
      await this.rateLimiter.acquire(combined)
    } catch (error: unknown) {
      throw classifyAbort(error) ?? new GazelleError('Gazelle request aborted while waiting for rate limit', 'GAZELLE_ABORTED', { cause: error })
    }

    const authHeader = this.authScheme === 'raw' ? apiKey : `token ${apiKey}`
    let response: Response
    try {
      response = await fetch(url, {
        method: 'GET',
        redirect: 'error',
        headers: {
          authorization: authHeader,
          accept: 'application/json',
          'user-agent': USER_AGENT,
        },
        signal: combined,
      })
    } catch (error: unknown) {
      throw classifyAbort(error)
        ?? new GazelleError(redactText(`Gazelle request failed: ${String(error)}`, apiKey), 'GAZELLE_NETWORK_ERROR', { cause: error })
    }

    if (response.status === 429) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after')) ?? (this.options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS)
      this.rateLimiter.backoff(retryAfterMs)
      throw new GazelleError(
        `Gazelle rate limit exceeded (HTTP 429); retry after ${Math.ceil(retryAfterMs / 1_000)}s`,
        'GAZELLE_RATE_LIMITED',
        { status: 429, retryAfterMs },
      )
    }

    if (!response.ok) {
      const status = response.status
      let detail = ''
      try {
        const body = await response.json() as GazelleWireEnvelope
        if (typeof body?.error === 'string' && body.error.trim() !== '') detail = body.error.trim()
      } catch (error: unknown) {
        const aborted = classifyAbort(error)
        if (aborted !== undefined) throw aborted
      }
      const code: GazelleErrorCode = status === 401 || status === 403
        ? 'GAZELLE_UNAUTHORIZED'
        : status === 404
          ? 'GAZELLE_NOT_FOUND'
          : 'GAZELLE_HTTP_ERROR'
      const message = `Gazelle API error (HTTP ${status})${detail !== '' ? `: ${detail}` : ''}`
      throw new GazelleError(redactText(message, apiKey), code, { status })
    }

    let envelope: GazelleWireEnvelope
    try {
      const parsed = await response.json() as unknown
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new GazelleError('Gazelle returned a non-object JSON envelope', 'GAZELLE_BAD_RESPONSE')
      }
      envelope = parsed as GazelleWireEnvelope
    } catch (error: unknown) {
      if (error instanceof GazelleError) throw error
      throw classifyAbort(error)
        ?? new GazelleError('Gazelle returned an unparseable response body', 'GAZELLE_BAD_RESPONSE', { cause: error })
    }

    if (envelope.status !== 'success') {
      const errText = typeof envelope.error === 'string' && envelope.error.trim() !== ''
        ? envelope.error.trim()
        : 'unknown error'
      const lower = errText.toLowerCase()
      const code: GazelleErrorCode = lower.includes('rate limit')
        ? 'GAZELLE_RATE_LIMITED'
        : lower.includes('bad id') || lower.includes('bad artistname') || lower.includes('missing artist') || lower.includes('not found')
          ? 'GAZELLE_NOT_FOUND'
          : lower.includes('unauthorized') || lower.includes('forbidden') || lower.includes('invalid token')
            ? 'GAZELLE_UNAUTHORIZED'
            : 'GAZELLE_API_FAILURE'
      throw new GazelleError(redactText(`Gazelle API failure: ${errText}`, apiKey), code)
    }

    return envelope.response
  }
}
