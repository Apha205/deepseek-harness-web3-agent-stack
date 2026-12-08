/**
 * Normalized and wire types for the Gazelle JSON API (`ajax.php`) and the
 * transparent persistent music graph store.
 *
 * All identifiers, errors, and structures are tracker-agnostic and follow the
 * standard Gazelle JSON schema (`action=artist`, `action=similar_artists`).
 *
 * @module dsh-tool-gazelle/types
 */

/** Supported `Authorization` header schemes across Gazelle forks. */
export const GAZELLE_AUTH_SCHEMES = ['token', 'raw'] as const
/** Header format: `'token'` sends `Authorization: token <key>`; `'raw'` sends `Authorization: <key>`. */
export type GazelleAuthScheme = (typeof GAZELLE_AUTH_SCHEMES)[number]

/** The 8 typed artist-release roles in Gazelle's ontology. */
export const GAZELLE_ROLE_NAMES = [
  'main',
  'guest',
  'remixer',
  'composer',
  'conductor',
  'dj',
  'producer',
  'arranger',
] as const
export type GazelleRoleName = (typeof GAZELLE_ROLE_NAMES)[number]

/** Progressive-disclosure views exposed by the single `gazelle_music` tool. */
export const GAZELLE_VIEWS = ['summary', 'discography', 'graph', 'browse'] as const
export type GazelleView = (typeof GAZELLE_VIEWS)[number]

/** Server-side sort orders supported by Gazelle `action=browse`. */
export const GAZELLE_BROWSE_SORTS = ['snatched', 'seeders', 'time', 'year', 'random'] as const
export type GazelleBrowseSort = (typeof GAZELLE_BROWSE_SORTS)[number]

/** Human-readable release types mapped to Gazelle numeric `releasetype` IDs. */
export const GAZELLE_RELEASE_TYPE_FILTERS = [
  'album',
  'soundtrack',
  'ep',
  'anthology',
  'compilation',
  'single',
  'live',
  'remix',
  'bootleg',
  'mixtape',
  'demo',
  'dj_mix',
] as const
export type GazelleReleaseTypeFilter = (typeof GAZELLE_RELEASE_TYPE_FILTERS)[number]

/** Classified error codes returned by {@link GazelleError}. */
export type GazelleErrorCode =
  | 'GAZELLE_NOT_CONFIGURED'
  | 'GAZELLE_INVALID_REQUEST'
  | 'GAZELLE_UNAUTHORIZED'
  | 'GAZELLE_RATE_LIMITED'
  | 'GAZELLE_NOT_FOUND'
  | 'GAZELLE_HTTP_ERROR'
  | 'GAZELLE_API_FAILURE'
  | 'GAZELLE_NETWORK_ERROR'
  | 'GAZELLE_TIMEOUT'
  | 'GAZELLE_ABORTED'
  | 'GAZELLE_BAD_RESPONSE'

// ── Wire shapes (raw Gazelle JSON payloads) ────────────────────────────────

export interface GazelleWireEnvelope<T = unknown> {
  status?: string
  error?: string
  response?: T
}

export interface GazelleWireSimilarItem {
  artist_id?: number | string
  artistId?: number | string
  id?: number | string
  name?: string
  score?: number | string
  similar_id?: number | string
  similarId?: number | string
}

export interface GazelleWireRoleArtist {
  id?: number | string
  aliasid?: number | string
  name?: string
}

export interface GazelleWireTorrent {
  id?: number | string
  media?: string
  format?: string
  encoding?: string
  seeders?: number | string
  leechers?: number | string
  snatched?: number | string
  size?: number | string
  freeTorrent?: boolean | number
}

export interface GazelleWireReleaseGroup {
  groupId?: number | string
  groupName?: string
  groupYear?: number | string | null
  groupCategoryID?: number | string
  tags?: string[]
  releaseType?: number | string
  wikiImage?: string | null
  groupVanityHouse?: boolean | number
  artists?: GazelleWireRoleArtist[] | null
  extendedArtists?: Record<string, GazelleWireRoleArtist[] | null | undefined> | null
  torrent?: GazelleWireTorrent[] | null
}

export interface GazelleWireTag {
  name?: string
  count?: number | string
}

export interface GazelleWireArtistStats {
  numGroups?: number | string
  numTorrents?: number | string
  numSeeders?: number | string
  numLeechers?: number | string
  numSnatches?: number | string
  numRequests?: number | string
}

export interface GazelleWireArtist {
  id?: number | string
  name?: string
  image?: string | null
  body?: string | null
  bodyBbcode?: string | null
  vanityHouse?: boolean | number
  tags?: GazelleWireTag[] | null
  similarArtists?: GazelleWireSimilarItem[] | null
  statistics?: GazelleWireArtistStats | null
  torrentgroup?: GazelleWireReleaseGroup[] | null
}

export interface GazelleWireBrowseTorrent {
  torrentId?: number | string
  format?: string
  encoding?: string
  media?: string
  seeders?: number | string
  leechers?: number | string
  snatches?: number | string
  artists?: GazelleWireRoleArtist[] | null
}

export interface GazelleWireBrowseItem {
  groupId?: number | string
  groupName?: string
  artist?: string
  groupYear?: number | string | null
  releaseType?: string | number
  tags?: string[] | null
  totalSnatched?: number | string
  totalSeeders?: number | string
  totalLeechers?: number | string
  snatches?: number | string
  seeders?: number | string
  torrents?: GazelleWireBrowseTorrent[] | null
}

export interface GazelleWireBrowseResponse {
  currentPage?: number | string
  pages?: number | string
  results?: GazelleWireBrowseItem[] | null
}

// ── Normalized domain types ────────────────────────────────────────────────

export interface GazelleTagCount {
  name: string
  count: number
}

export interface GazelleSimilarArtist {
  artistId: number
  name: string
  score: number
  similarId?: number
}

export interface GazelleArtistStats {
  numGroups: number
  numTorrents: number
  numSeeders: number
  numLeechers: number
  numSnatches: number
  numRequests: number
}

export interface GazelleCollaborator {
  artistId: number
  name: string
  roles: GazelleRoleName[]
  sharedGroups: number
  sampleGroups: string[]
}

export interface GazelleReleaseGroup {
  groupId: number
  groupName: string
  groupYear?: number
  releaseType: number
  releaseTypeName: string
  tags: string[]
  /** Roles played by the queried artist on this release group. */
  artistRoles: GazelleRoleName[]
  /** Main credited artists on this release group. */
  mainArtists: string[]
  torrentCount: number
  formats: string[]
  seeders: number
  snatches: number
}

export interface GazelleArtist {
  artistId: number
  name: string
  vanityHouse: boolean
  image?: string
  bio?: string
  tags: GazelleTagCount[]
  similarArtists: GazelleSimilarArtist[]
  statistics: GazelleArtistStats
  /** Collaborators derived across all 8 Gazelle roles on shared release groups. */
  collaborators: GazelleCollaborator[]
  /** Bounded list of normalized release groups. */
  releases: GazelleReleaseGroup[]
  totalReleases: number
  releasesTruncated: boolean
}

// ── Graph, discovery, and path types ───────────────────────────────────────

export interface GazelleGraphNode {
  artistId: number
  name: string
  /** Similarity score to the seed artist (`0` for the seed itself). */
  scoreFromSeed: number
  /** Number of edges to other 1-hop neighbors in the ego-network. */
  neighborDegree: number
  /** Names of other 1-hop neighbors directly connected to this artist. */
  connectedNeighbors: string[]
}

export interface GazelleGraphEdge {
  sourceId: number
  targetId: number
  score: number
  similarId?: number
  /** `seed` for seed↔neighbor edges; `neighbor` for neighbor↔neighbor edges. */
  kind: 'seed' | 'neighbor'
}

export interface GazelleGraphCluster {
  id: number
  members: Array<{ artistId: number; name: string; scoreFromSeed: number }>
  internalEdges: number
}

export interface GazelleDiscoveryCandidate {
  artistId: number
  name: string
  /** Shortest hop distance from the nearest seed (`1` for multi-seed shared neighbors, `2..depth` for deeper picks). */
  minHops: number
  /** Number of seeds that reach this candidate (always `1` for single-seed exploration). */
  seedCoverage: number
  /** Number of distinct bridge paths leading into this candidate. */
  bridgeCount: number
  /** Aggregate weighted relevance score. */
  score: number
  /** Known genre tags on this candidate (when previously observed). */
  tags: string[]
  /** Human-readable bridge trail explaining how this candidate connects to the seed(s). */
  via: string[]
}

export interface GazelleGraphResult {
  seeds: Array<{ artistId: number; name: string }>
  depth: number
  tagFilter: string[]
  /** Populated for single-seed ego-networks: connected components of 1-hop neighbors. */
  clusters: GazelleGraphCluster[]
  /** Ranked discovery recommendations (2..depth hops for single seed; bridging candidates for multi-seed). */
  recommendations: GazelleDiscoveryCandidate[]
  /** Total neighbor↔neighbor edges observed in the 1-hop ego-network (single-seed). */
  neighborEdgesCount: number
}

export interface GazellePathStep {
  fromId: number
  fromName: string
  toId: number
  toName: string
  relation: 'similar' | 'collaborator'
  score?: number
  roles?: GazelleRoleName[]
  sampleGroups?: string[]
}

export interface GazelleConnectionResult {
  from: { artistId: number; name: string }
  to: { artistId: number; name: string }
  connected: boolean
  hops?: number
  path: GazellePathStep[]
  sharedTags: string[]
  sharedCollaborators: string[]
}

// ── Unified selector & request types ───────────────────────────────────────

/** Either an artist name or an explicit numeric ID (`id:123` when passed as a string). */
export type GazelleArtistSelector =
  | { artistId: number }
  | { artistName: string }

export interface GazelleArtistRequest {
  artistId?: number
  artistName?: string
  releasesOnly?: boolean
  releaseLimit?: number
  collaboratorLimit?: number
}

export interface GazelleGraphRequest {
  seeds: GazelleArtistSelector[]
  depth?: number
  tags?: string[]
  limit?: number
  maxNewFetches?: number
}

export interface GazelleBrowseGroup {
  groupId: number
  groupName: string
  artist: string
  artistIds: number[]
  groupYear?: number
  releaseType: string
  tags: string[]
  formats: string[]
  torrentCount: number
  seeders: number
  snatches: number
}

export interface GazelleBrowseResult {
  currentPage: number
  pages: number
  results: GazelleBrowseGroup[]
  filters: {
    query?: string
    year?: string
    releaseType?: GazelleReleaseTypeFilter
    tags: string[]
    sort: GazelleBrowseSort
  }
}

export interface GazelleBrowseRequest {
  query?: string
  /** Exact year (`"2026"`) or range (`"1995-2000"`, `"-2000"`, `"2020-"`). */
  year?: string
  releaseType?: GazelleReleaseTypeFilter
  tags?: string[]
  sort?: GazelleBrowseSort
  page?: number
  limit?: number
}

export interface GazelleConnectRequest {
  from: GazelleArtistSelector
  to: GazelleArtistSelector
  maxDepth?: number
  maxNewFetches?: number
}
