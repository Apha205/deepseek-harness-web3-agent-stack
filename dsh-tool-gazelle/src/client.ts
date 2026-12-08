/**
 * `GazelleClient`: a read-only, rate-limited, cached client for standard
 * Gazelle JSON APIs (`ajax.php`).
 *
 * - Authenticates via the `Authorization` header (`token <key>` or raw `<key>`),
 *   never via URL query parameters.
 * - Rejects HTTP redirects so the API key is never replayed to another origin.
 * - Routes every outbound request through a conservative sliding-window +
 *   minimum-spacing rate limiter and shares an in-memory TTL cache.
 * - Supports optional read-only credential fallback from a local Prowlarr
 *   SQLite database when `GAZELLE_API_KEY` is not set directly.
 * - Reconstructs the 1-hop similar-artist ego-network (including
 *   neighbor↔neighbor edges and clusters) plus ranked 2-hop candidates.
 *
 * @module dsh-tool-gazelle/client
 */

import { resolveFromProwlarrDb } from './prowlarr-db.ts'
import { GazelleRateLimiter, parseRetryAfterMs, TtlCache } from './rate-limit.ts'
import { GAZELLE_ROLE_NAMES } from './types.ts'
import type {
  GazelleArtist,
  GazelleArtistGraph,
  GazelleArtistRequest,
  GazelleArtistStats,
  GazelleAuthScheme,
  GazelleCollaborator,
  GazelleErrorCode,
  GazelleGraphCluster,
  GazelleGraphEdge,
  GazelleGraphNode,
  GazelleGraphRequest,
  GazelleReleaseGroup,
  GazelleRoleName,
  GazelleSimilarArtist,
  GazelleSimilarRequest,
  GazelleTagCount,
  GazelleTwoHopBridge,
  GazelleTwoHopCandidate,
  GazelleWireArtist,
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
export const DEFAULT_CACHE_TTL_MS = 15 * 60_000
export const DEFAULT_RELEASE_LIMIT = 30
export const DEFAULT_COLLABORATOR_LIMIT = 25
export const DEFAULT_GRAPH_NEIGHBORS = 8
export const MAX_GRAPH_NEIGHBORS = 15
export const DEFAULT_TWO_HOP_LIMIT = 15
export const MAX_BIO_CHARS = 800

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

/** Legacy Gazelle numeric role map (`extendedArtists` keys `1..8`). */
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
  /** Base origin (plus optional subpath) of the Gazelle instance, e.g. `https://tracker.example`. */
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
  /** Max outbound requests per sliding window (default 5). */
  rateLimitRequests?: number
  /** Rate-limit sliding window duration in ms (default 10_000). */
  rateLimitWindowMs?: number
  /** Minimum spacing between outbound requests in ms (default 250). */
  minSpacingMs?: number
  /** Cache TTL in ms (default 900_000 = 15 minutes; `0` disables caching). */
  cacheTtlMs?: number
  /** Injectable rate limiter for tests. */
  rateLimiter?: GazelleRateLimiter
  /** Injectable clock for cache timestamps in tests. */
  now?: () => number
}

/** Replace every literal occurrence of the API key in free text. */
export function redactText(text: string, apiKey: string): string {
  return apiKey.length > 0 ? text.split(apiKey).join(REDACTED) : text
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
  // Fallback when a Gazelle fork omits extendedArtists or leaves role 1 empty.
  if (!roles.has('main') && Array.isArray(group.artists)) {
    pushRole('main', group.artists)
  }
  return roles
}

/**
 * Normalize a raw `action=artist` payload into a compact, role-aware artist
 * ontology object suitable for LLM reasoning.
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

  // Aggregated tags sorted by count descending.
  const tags: GazelleTagCount[] = []
  if (Array.isArray(wire.tags)) {
    for (const rawTag of wire.tags) {
      const tagName = cleanText(rawTag?.name)
      if (tagName === undefined) continue
      tags.push({ name: tagName, count: toNonNegInt(rawTag?.count, 1) })
    }
  }
  tags.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))

  // Release groups + collaborator graph across all 8 Gazelle artist roles.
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

/**
 * Pure graph builder: reconstructs the induced 1-hop ego-network (including
 * neighbor↔neighbor edges and connected-component clusters) plus ranked 2-hop
 * recommendation candidates.
 */
export function buildArtistGraph(input: {
  seed: { artistId: number; name: string }
  seedSimilar: readonly GazelleSimilarArtist[]
  neighborSimilar: ReadonlyMap<number, readonly GazelleSimilarArtist[]>
  includeTwoHop: boolean
  twoHopLimit: number
  meta: GazelleArtistGraph['meta']
}): GazelleArtistGraph {
  const { seed, seedSimilar, neighborSimilar, includeTwoHop, twoHopLimit, meta } = input

  const neighborById = new Map<number, GazelleSimilarArtist>()
  for (const n of seedSimilar) {
    if (n.artistId !== seed.artistId) neighborById.set(n.artistId, n)
  }

  // Canonical undirected edge map keyed by `minId:maxId`.
  const edgeMap = new Map<string, GazelleGraphEdge>()
  const addEdge = (a: number, b: number, score: number, kind: 'seed' | 'neighbor', similarId?: number) => {
    if (a === b) return
    const sourceId = Math.min(a, b)
    const targetId = Math.max(a, b)
    const key = `${sourceId}:${targetId}`
    const existing = edgeMap.get(key)
    if (existing === undefined || score > existing.score) {
      edgeMap.set(key, {
        sourceId,
        targetId,
        score,
        kind,
        ...similarId !== undefined ? { similarId } : {},
      })
    }
  }

  // Seed ↔ 1-hop neighbor edges.
  for (const n of neighborById.values()) {
    addEdge(seed.artistId, n.artistId, n.score, 'seed', n.similarId)
  }

  // Adjacency among 1-hop neighbors + 2-hop candidate accumulator.
  const neighborAdj = new Map<number, Set<number>>()
  for (const id of neighborById.keys()) neighborAdj.set(id, new Set())

  const twoHopAcc = new Map<number, { artistId: number; name: string; bridges: GazelleTwoHopBridge[] }>()

  for (const [bridgeId, list] of neighborSimilar.entries()) {
    const bridge = neighborById.get(bridgeId)
    if (bridge === undefined) continue
    for (const candidate of list) {
      if (candidate.artistId === seed.artistId || candidate.artistId === bridgeId) continue
      if (neighborById.has(candidate.artistId)) {
        // Neighbor ↔ neighbor edge inside the 1-hop ego-network!
        addEdge(bridgeId, candidate.artistId, candidate.score, 'neighbor', candidate.similarId)
        neighborAdj.get(bridgeId)!.add(candidate.artistId)
        neighborAdj.get(candidate.artistId)!.add(bridgeId)
      } else if (includeTwoHop) {
        // 2-hop recommendation candidate bridged by `bridge`.
        let entry = twoHopAcc.get(candidate.artistId)
        if (entry === undefined) {
          entry = { artistId: candidate.artistId, name: candidate.name, bridges: [] }
          twoHopAcc.set(candidate.artistId, entry)
        }
        if (!entry.bridges.some(b => b.artistId === bridgeId)) {
          entry.bridges.push({
            artistId: bridgeId,
            name: bridge.name,
            seedToBridgeScore: bridge.score,
            bridgeToCandidateScore: candidate.score,
          })
        }
      }
    }
  }

  // Build nodes (seed first, then 1-hop neighbors sorted by scoreFromSeed desc).
  const nodes: GazelleGraphNode[] = [
    {
      artistId: seed.artistId,
      name: seed.name,
      scoreFromSeed: 0,
      neighborDegree: neighborById.size,
      connectedNeighbors: [...neighborById.values()]
        .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
        .map(n => n.name),
    },
    ...[...neighborById.values()]
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
      .map(n => {
        const peers = [...(neighborAdj.get(n.artistId) ?? [])]
          .map(id => neighborById.get(id)!)
          .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
        return {
          artistId: n.artistId,
          name: n.name,
          scoreFromSeed: n.score,
          neighborDegree: peers.length,
          connectedNeighbors: peers.map(p => p.name),
        }
      }),
  ]

  // Connected components of the 1-hop neighbor subgraph (seed removed).
  const visited = new Set<number>()
  const rawClusters: Array<{ members: Array<{ artistId: number; name: string; scoreFromSeed: number }>; internalEdges: number }> = []
  for (const neighbor of neighborById.values()) {
    if (visited.has(neighbor.artistId)) continue
    const queue = [neighbor.artistId]
    visited.add(neighbor.artistId)
    const componentIds: number[] = []
    while (queue.length > 0) {
      const cur = queue.shift()!
      componentIds.push(cur)
      for (const next of neighborAdj.get(cur) ?? []) {
        if (!visited.has(next)) {
          visited.add(next)
          queue.push(next)
        }
      }
    }
    const memberSet = new Set(componentIds)
    let internalEdges = 0
    for (const id of componentIds) {
      for (const peer of neighborAdj.get(id) ?? []) {
        if (memberSet.has(peer) && id < peer) internalEdges += 1
      }
    }
    const members = componentIds
      .map(id => {
        const item = neighborById.get(id)!
        return { artistId: item.artistId, name: item.name, scoreFromSeed: item.score }
      })
      .sort((a, b) => b.scoreFromSeed - a.scoreFromSeed || a.name.localeCompare(b.name))
    rawClusters.push({ members, internalEdges })
  }

  rawClusters.sort((a, b) =>
    b.members.length - a.members.length
    || b.internalEdges - a.internalEdges
    || (b.members[0]?.scoreFromSeed ?? 0) - (a.members[0]?.scoreFromSeed ?? 0),
  )
  const clusters: GazelleGraphCluster[] = rawClusters.map((c, idx) => ({ id: idx + 1, ...c }))

  // Rank 2-hop candidates by multi-bridge convergence & geometric-mean affinity.
  const twoHopCandidates: GazelleTwoHopCandidate[] = includeTwoHop
    ? [...twoHopAcc.values()]
        .map(entry => {
          const bridges = [...entry.bridges].sort(
            (a, b) => b.bridgeToCandidateScore - a.bridgeToCandidateScore || b.seedToBridgeScore - a.seedToBridgeScore,
          )
          const combinedScore = bridges.reduce(
            (sum, b) => sum + Math.round(Math.sqrt(Math.max(0, b.seedToBridgeScore) * Math.max(0, b.bridgeToCandidateScore))),
            0,
          )
          return {
            artistId: entry.artistId,
            name: entry.name,
            bridgeCount: bridges.length,
            combinedScore,
            bridges,
          }
        })
        .sort((a, b) => b.bridgeCount - a.bridgeCount || b.combinedScore - a.combinedScore || a.name.localeCompare(b.name))
        .slice(0, Math.max(0, twoHopLimit))
    : []

  const edges = [...edgeMap.values()].sort((a, b) =>
    (a.kind === b.kind ? 0 : a.kind === 'seed' ? -1 : 1) || b.score - a.score || a.sourceId - b.sourceId,
  )

  return {
    seed,
    nodes,
    edges,
    clusters,
    twoHopCandidates,
    meta,
  }
}

/** Read-only, rate-limited, cached Gazelle JSON API client. */
export class GazelleClient {
  private readonly rateLimiter: GazelleRateLimiter
  private readonly artistCache: TtlCache<GazelleWireArtist>
  private readonly similarCache: TtlCache<GazelleSimilarArtist[]>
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
    const ttlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.artistCache = new TtlCache<GazelleWireArtist>({ ttlMs, maxEntries: 256, ...options.now !== undefined ? { now: options.now } : {} })
    this.similarCache = new TtlCache<GazelleSimilarArtist[]>({ ttlMs, maxEntries: 1024, ...options.now !== undefined ? { now: options.now } : {} })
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

  /** Whether the client has enough configuration to issue requests. */
  configured(): boolean {
    return this.resolveCredentials() !== undefined
  }

  /** Clear cached API responses. */
  clearCache(): void {
    this.artistCache.clear()
    this.similarCache.clear()
  }

  /**
   * Fetch and normalize an artist ontology (`ajax.php?action=artist`) by
   * `artistId` or `artistName`.
   */
  async getArtist(request: GazelleArtistRequest, signal?: AbortSignal): Promise<GazelleArtist> {
    const { wire } = await this.fetchArtistWire(request, signal)
    const mapped = mapArtist(wire, {
      ...request.releaseLimit !== undefined ? { releaseLimit: request.releaseLimit } : {},
      ...request.collaboratorLimit !== undefined ? { collaboratorLimit: request.collaboratorLimit } : {},
    })
    if (mapped === undefined) {
      throw new GazelleError('Gazelle returned an artist payload without a valid id/name', 'GAZELLE_BAD_RESPONSE')
    }
    return mapped
  }

  /**
   * Fetch 1-hop similar artists (`ajax.php?action=similar_artists`), resolving
   * `artistName` via `action=artist` when no `artistId` is provided.
   */
  async getSimilarArtists(
    request: GazelleSimilarRequest,
    signal?: AbortSignal,
  ): Promise<{ artistId: number; artistName?: string; similarArtists: GazelleSimilarArtist[]; cacheHit: boolean }> {
    const limit = request.limit
    if (request.artistId === undefined) {
      const artistName = request.artistName?.trim() ?? ''
      if (artistName === '') {
        throw new GazelleError('Provide either artistId or artistName', 'GAZELLE_INVALID_REQUEST')
      }
      const { wire, cacheHit } = await this.fetchArtistWire({ artistName }, signal)
      const resolvedId = toInt(wire.id)
      const resolvedName = cleanText(wire.name)
      if (resolvedId === undefined || resolvedId <= 0) {
        throw new GazelleError('Gazelle returned an artist payload without a valid id', 'GAZELLE_BAD_RESPONSE')
      }
      const similar = mapSimilarArtists(wire.similarArtists, limit)
      return {
        artistId: resolvedId,
        ...resolvedName !== undefined ? { artistName: resolvedName } : {},
        similarArtists: similar,
        cacheHit,
      }
    }

    const { list, cacheHit } = await this.fetchSimilarById(request.artistId, limit, signal)
    return {
      artistId: request.artistId,
      similarArtists: limit !== undefined ? list.slice(0, limit) : list,
      cacheHit,
    }
  }

  /**
   * Reconstruct the induced 1-hop similar-artist ego-network (including
   * neighbor↔neighbor edges and clusters) and optional 2-hop candidates.
   */
  async getArtistGraph(request: GazelleGraphRequest, signal?: AbortSignal): Promise<GazelleArtistGraph> {
    const neighborsRequested = Math.min(
      Math.max(1, request.neighbors ?? DEFAULT_GRAPH_NEIGHBORS),
      MAX_GRAPH_NEIGHBORS,
    )
    const includeTwoHop = request.includeTwoHop ?? true
    const twoHopLimit = request.twoHopLimit ?? DEFAULT_TWO_HOP_LIMIT

    let apiCallsUsed = 0
    let cacheHits = 0

    // Step 1: Fetch seed artist (gives us canonical id, name, and 1-hop similarArtists in one call).
    const { wire: seedWire, cacheHit: seedHit } = await this.fetchArtistWire({
      ...request.artistId !== undefined ? { artistId: request.artistId } : {},
      ...request.artistName !== undefined ? { artistName: request.artistName } : {},
      releasesOnly: true,
    }, signal)
    if (seedHit) cacheHits += 1
    else apiCallsUsed += 1

    const seedId = toInt(seedWire.id)
    const seedName = cleanText(seedWire.name)
    if (seedId === undefined || seedId <= 0 || seedName === undefined) {
      throw new GazelleError('Gazelle returned an artist payload without a valid id/name', 'GAZELLE_BAD_RESPONSE')
    }

    const seedSimilar = mapSimilarArtists(seedWire.similarArtists, neighborsRequested)
    const neighborSimilar = new Map<number, GazelleSimilarArtist[]>()
    let failedNeighbors = 0

    // Step 2: Expand top-k 1-hop neighbors sequentially through the rate limiter + cache.
    for (const neighbor of seedSimilar) {
      if (signal?.aborted === true) {
        throw new GazelleError('Gazelle graph request aborted', 'GAZELLE_ABORTED', { cause: signal.reason })
      }
      try {
        const { list, cacheHit } = await this.fetchSimilarById(neighbor.artistId, 50, signal)
        if (cacheHit) cacheHits += 1
        else apiCallsUsed += 1
        neighborSimilar.set(neighbor.artistId, list)
      } catch (error: unknown) {
        if (error instanceof GazelleError && (
          error.code === 'GAZELLE_ABORTED'
          || error.code === 'GAZELLE_UNAUTHORIZED'
          || error.code === 'GAZELLE_RATE_LIMITED'
        )) {
          throw error
        }
        failedNeighbors += 1
      }
    }

    return buildArtistGraph({
      seed: { artistId: seedId, name: seedName },
      seedSimilar,
      neighborSimilar,
      includeTwoHop,
      twoHopLimit,
      meta: {
        neighborsRequested,
        neighborsExpanded: neighborSimilar.size,
        failedNeighbors,
        apiCallsUsed,
        cacheHits,
      },
    })
  }

  private async fetchArtistWire(
    request: { artistId?: number; artistName?: string; releasesOnly?: boolean },
    signal?: AbortSignal,
  ): Promise<{ wire: GazelleWireArtist; cacheHit: boolean }> {
    const params = new URLSearchParams({ action: 'artist' })
    let cacheKey: string
    const releasesFlag = request.releasesOnly === true ? '1' : '0'

    if (request.artistId !== undefined) {
      if (!Number.isInteger(request.artistId) || request.artistId < 1) {
        throw new GazelleError('artistId must be a positive integer', 'GAZELLE_INVALID_REQUEST')
      }
      params.set('id', String(request.artistId))
      cacheKey = `artist:id:${request.artistId}:ro:${releasesFlag}`
    } else if (request.artistName !== undefined && request.artistName.trim() !== '') {
      const trimmed = request.artistName.trim()
      params.set('artistname', trimmed)
      cacheKey = `artist:name:${trimmed.toLowerCase()}:ro:${releasesFlag}`
    } else {
      throw new GazelleError('Provide either artistId or artistName', 'GAZELLE_INVALID_REQUEST')
    }
    if (request.releasesOnly === true) params.set('artistreleases', '1')

    const cached = this.artistCache.get(cacheKey)
    if (cached !== undefined) return { wire: cached, cacheHit: true }

    const response = await this.ajaxGet(params, signal)
    if (response === null || typeof response !== 'object' || Array.isArray(response)) {
      throw new GazelleError('Gazelle returned an invalid artist response', 'GAZELLE_BAD_RESPONSE')
    }
    const wire = response as GazelleWireArtist
    this.artistCache.set(cacheKey, wire)
    // Also populate canonical ID and similar-artists cache entries to avoid duplicate calls.
    const resolvedId = toInt(wire.id)
    if (resolvedId !== undefined && resolvedId > 0) {
      this.artistCache.set(`artist:id:${resolvedId}:ro:${releasesFlag}`, wire)
      if (Array.isArray(wire.similarArtists)) {
        this.similarCache.set(`similar:${resolvedId}`, mapSimilarArtists(wire.similarArtists))
      }
    }
    return { wire, cacheHit: false }
  }

  private async fetchSimilarById(
    artistId: number,
    limit: number | undefined,
    signal?: AbortSignal,
  ): Promise<{ list: GazelleSimilarArtist[]; cacheHit: boolean }> {
    if (!Number.isInteger(artistId) || artistId < 1) {
      throw new GazelleError('artistId must be a positive integer', 'GAZELLE_INVALID_REQUEST')
    }
    const cacheKey = `similar:${artistId}`
    const cached = this.similarCache.get(cacheKey)
    if (cached !== undefined) return { list: cached, cacheHit: true }

    const params = new URLSearchParams({
      action: 'similar_artists',
      id: String(artistId),
      // Request full list (50) so cache serves any smaller limit later.
      limit: String(Math.max(50, limit ?? 50)),
    })
    const response = await this.ajaxGet(params, signal)
    if (!Array.isArray(response)) {
      throw new GazelleError('Gazelle returned a non-array similar_artists payload', 'GAZELLE_BAD_RESPONSE')
    }
    const list = mapSimilarArtists(response as GazelleWireSimilarItem[])
    this.similarCache.set(cacheKey, list)
    return { list, cacheHit: false }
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
