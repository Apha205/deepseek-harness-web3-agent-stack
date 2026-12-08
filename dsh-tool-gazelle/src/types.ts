/**
 * Normalized and wire types for the Gazelle JSON API (`ajax.php`).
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

// ── Ego-network & 2-hop graph types ────────────────────────────────────────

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

export interface GazelleTwoHopBridge {
  artistId: number
  name: string
  seedToBridgeScore: number
  bridgeToCandidateScore: number
}

export interface GazelleTwoHopCandidate {
  artistId: number
  name: string
  bridgeCount: number
  /** Sum of geometric means `round(sqrt(seedToBridge * bridgeToCandidate))` across bridges. */
  combinedScore: number
  bridges: GazelleTwoHopBridge[]
}

export interface GazelleArtistGraph {
  seed: { artistId: number; name: string }
  nodes: GazelleGraphNode[]
  edges: GazelleGraphEdge[]
  /** Connected components of the 1-hop neighbor subgraph (seed removed). */
  clusters: GazelleGraphCluster[]
  /** Artists 2 hops away, ranked by multi-bridge convergence and weighted score. */
  twoHopCandidates: GazelleTwoHopCandidate[]
  meta: {
    neighborsRequested: number
    neighborsExpanded: number
    failedNeighbors: number
    apiCallsUsed: number
    cacheHits: number
  }
}

// ── Request types ──────────────────────────────────────────────────────────

export interface GazelleArtistRequest {
  artistId?: number
  artistName?: string
  releasesOnly?: boolean
  releaseLimit?: number
  collaboratorLimit?: number
}

export interface GazelleSimilarRequest {
  artistId?: number
  artistName?: string
  limit?: number
}

export interface GazelleGraphRequest {
  artistId?: number
  artistName?: string
  neighbors?: number
  includeTwoHop?: boolean
  twoHopLimit?: number
}
