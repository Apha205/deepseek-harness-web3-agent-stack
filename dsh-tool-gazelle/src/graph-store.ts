/**
 * Transparent persistent SQLite graph store (`graph.db`) for Gazelle artist
 * ontology, similarity edges, and role-typed collaborator edges.
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`) with zero external
 * dependencies. Every normal API lookup writes its findings here, letting the
 * music graph grow organically around the user's taste across restarts without
 * ever doing bulk scraping or exposing local-vs-remote concepts to the agent.
 *
 * @module dsh-tool-gazelle/graph-store
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  GazelleArtist,
  GazelleArtistStats,
  GazelleDiscoveryCandidate,
  GazelleGraphCluster,
  GazellePathStep,
  GazelleReleaseGroup,
  GazelleRoleName,
  GazelleSimilarArtist,
  GazelleTagCount,
} from './types.ts'

/** Default freshness window for cached graph nodes (7 days). */
export const DEFAULT_GRAPH_TTL_MS = 7 * 24 * 60 * 60_000

export interface StoredArtistRecord {
  artistId: number
  name: string
  vanityHouse: boolean
  image?: string
  bio?: string
  stats?: GazelleArtistStats
  tags: GazelleTagCount[]
  releases: GazelleReleaseGroup[]
  artistFetchedAt?: number
  similarFetchedAt?: number
}

export interface GraphNeighborEdge {
  artistId: number
  name: string
  score: number
  similarId?: number
}

export interface GraphCollabEdge {
  artistId: number
  name: string
  roles: GazelleRoleName[]
  sharedGroups: number
  sampleGroups: string[]
}

export interface GraphStoreOptions {
  /** Path to SQLite file (e.g. `/data/gazelle/graph.db`), or `':memory:'`. */
  dbPath?: string
  /** Freshness window in milliseconds before a node is lazily re-fetched (default 7 days). */
  ttlMs?: number
  /** Injectable clock for deterministic tests. */
  now?: () => number
}

interface ArtistRow {
  artist_id: number
  name: string
  vanity_house: number
  image: string | null
  bio: string | null
  stats_json: string | null
  tags_json: string | null
  releases_json: string | null
  artist_fetched_at: number | null
  similar_fetched_at: number | null
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (raw === null || raw === undefined || raw === '') return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase()
}

/**
 * Persistent read-through music graph backed by `node:sqlite`.
 */
export class GazelleGraphStore {
  private readonly db: DatabaseSync
  private readonly ttlMs: number
  private readonly now: () => number
  private closed = false

  constructor(options: GraphStoreOptions = {}) {
    const dbPath = options.dbPath?.trim() || ':memory:'
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.ttlMs = Math.max(0, Math.floor(options.ttlMs ?? DEFAULT_GRAPH_TTL_MS))
    this.now = options.now ?? (() => Date.now())
    this.initSchema()
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS artists (
        artist_id          INTEGER PRIMARY KEY,
        name               TEXT NOT NULL,
        name_lower         TEXT NOT NULL,
        vanity_house       INTEGER NOT NULL DEFAULT 0,
        image              TEXT,
        bio                TEXT,
        stats_json         TEXT,
        tags_json          TEXT,
        releases_json      TEXT,
        artist_fetched_at  INTEGER,
        similar_fetched_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_artists_name_lower ON artists(name_lower);

      CREATE TABLE IF NOT EXISTS artist_tags (
        artist_id INTEGER NOT NULL,
        tag       TEXT NOT NULL,
        count     INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (artist_id, tag)
      );
      CREATE INDEX IF NOT EXISTS idx_artist_tags_tag ON artist_tags(tag);

      CREATE TABLE IF NOT EXISTS similar_edges (
        source_id  INTEGER NOT NULL,
        target_id  INTEGER NOT NULL,
        score      INTEGER NOT NULL DEFAULT 0,
        similar_id INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (source_id, target_id)
      );
      CREATE INDEX IF NOT EXISTS idx_similar_edges_source ON similar_edges(source_id, score DESC);

      CREATE TABLE IF NOT EXISTS collab_edges (
        source_id          INTEGER NOT NULL,
        target_id          INTEGER NOT NULL,
        roles_json         TEXT NOT NULL,
        shared_groups      INTEGER NOT NULL DEFAULT 1,
        sample_groups_json TEXT NOT NULL,
        updated_at         INTEGER NOT NULL,
        PRIMARY KEY (source_id, target_id)
      );
      CREATE INDEX IF NOT EXISTS idx_collab_edges_source ON collab_edges(source_id, shared_groups DESC);
    `)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  /** Whether a recorded timestamp is still within the freshness window. */
  isFresh(fetchedAt: number | undefined): boolean {
    if (this.ttlMs === 0 || fetchedAt === undefined) return false
    return this.now() - fetchedAt < this.ttlMs
  }

  private rowToRecord(row: ArtistRow): StoredArtistRecord {
    const stats = parseJson<GazelleArtistStats | undefined>(row.stats_json, undefined)
    const tags = parseJson<GazelleTagCount[]>(row.tags_json, [])
    const releases = parseJson<GazelleReleaseGroup[]>(row.releases_json, [])
    return {
      artistId: row.artist_id,
      name: row.name,
      vanityHouse: row.vanity_house === 1,
      ...row.image !== null ? { image: row.image } : {},
      ...row.bio !== null ? { bio: row.bio } : {},
      ...stats !== undefined ? { stats } : {},
      tags,
      releases,
      ...row.artist_fetched_at !== null ? { artistFetchedAt: row.artist_fetched_at } : {},
      ...row.similar_fetched_at !== null ? { similarFetchedAt: row.similar_fetched_at } : {},
    }
  }

  getArtistById(artistId: number): StoredArtistRecord | undefined {
    const row = this.db.prepare('SELECT * FROM artists WHERE artist_id = ?').get(artistId) as ArtistRow | undefined
    return row !== undefined ? this.rowToRecord(row) : undefined
  }

  getArtistByName(name: string): StoredArtistRecord | undefined {
    const lower = name.trim().toLowerCase()
    if (lower === '') return undefined
    const row = this.db
      .prepare('SELECT * FROM artists WHERE name_lower = ? ORDER BY COALESCE(artist_fetched_at, 0) DESC LIMIT 1')
      .get(lower) as ArtistRow | undefined
    return row !== undefined ? this.rowToRecord(row) : undefined
  }

  /** Build a full normalized {@link GazelleArtist} from stored artist, similar, and collab rows. */
  assembleArtist(
    record: StoredArtistRecord,
    options: { releasesOnly?: boolean; releaseLimit?: number; collaboratorLimit?: number } = {},
  ): GazelleArtist {
    const similarArtists = this.getSimilarNeighbors(record.artistId)
    const collabs = this.getCollaborators(record.artistId, options.collaboratorLimit)
    const filteredReleases = options.releasesOnly === true
      ? record.releases.filter(r => r.artistRoles.includes('main'))
      : record.releases
    const releaseLimit = options.releaseLimit ?? filteredReleases.length
    const boundedReleases = filteredReleases.slice(0, Math.max(0, releaseLimit))

    return {
      artistId: record.artistId,
      name: record.name,
      vanityHouse: record.vanityHouse,
      ...record.image !== undefined ? { image: record.image } : {},
      ...record.bio !== undefined ? { bio: record.bio } : {},
      tags: record.tags,
      similarArtists,
      statistics: record.stats ?? {
        numGroups: filteredReleases.length,
        numTorrents: 0,
        numSeeders: 0,
        numLeechers: 0,
        numSnatches: 0,
        numRequests: 0,
      },
      collaborators: collabs,
      releases: boundedReleases,
      totalReleases: filteredReleases.length,
      releasesTruncated: filteredReleases.length > boundedReleases.length,
    }
  }

  /** Persist a full artist ontology payload (node, tags, similar edges, and role-typed collaborators). */
  saveArtist(artist: GazelleArtist): void {
    const ts = this.now()
    this.db.exec('BEGIN')
    try {
      this.db.prepare(`
        INSERT INTO artists (
          artist_id, name, name_lower, vanity_house, image, bio,
          stats_json, tags_json, releases_json, artist_fetched_at, similar_fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(artist_id) DO UPDATE SET
          name = excluded.name,
          name_lower = excluded.name_lower,
          vanity_house = excluded.vanity_house,
          image = excluded.image,
          bio = excluded.bio,
          stats_json = excluded.stats_json,
          tags_json = excluded.tags_json,
          releases_json = excluded.releases_json,
          artist_fetched_at = excluded.artist_fetched_at,
          similar_fetched_at = excluded.similar_fetched_at
      `).run(
        artist.artistId,
        artist.name,
        artist.name.toLowerCase(),
        artist.vanityHouse ? 1 : 0,
        artist.image ?? null,
        artist.bio ?? null,
        JSON.stringify(artist.statistics),
        JSON.stringify(artist.tags),
        JSON.stringify(artist.releases),
        ts,
        ts,
      )

      // Replace tags for this artist.
      this.db.prepare('DELETE FROM artist_tags WHERE artist_id = ?').run(artist.artistId)
      const insertTag = this.db.prepare('INSERT OR REPLACE INTO artist_tags (artist_id, tag, count) VALUES (?, ?, ?)')
      for (const tag of artist.tags) {
        insertTag.run(artist.artistId, normalizeTag(tag.name), tag.count)
      }

      // Upsert similar artists as stub nodes + symmetric edges.
      this.upsertSimilarListInTx(artist.artistId, artist.similarArtists, ts)

      // Upsert collaborators as stub nodes + bidirectional collaborator edges.
      const upsertStub = this.db.prepare(`
        INSERT INTO artists (artist_id, name, name_lower)
        VALUES (?, ?, ?)
        ON CONFLICT(artist_id) DO UPDATE SET
          name = CASE WHEN artists.artist_fetched_at IS NULL THEN excluded.name ELSE artists.name END,
          name_lower = CASE WHEN artists.artist_fetched_at IS NULL THEN excluded.name_lower ELSE artists.name_lower END
      `)
      const upsertCollab = this.db.prepare(`
        INSERT INTO collab_edges (source_id, target_id, roles_json, shared_groups, sample_groups_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_id, target_id) DO UPDATE SET
          roles_json = excluded.roles_json,
          shared_groups = MAX(collab_edges.shared_groups, excluded.shared_groups),
          sample_groups_json = excluded.sample_groups_json,
          updated_at = excluded.updated_at
      `)
      for (const c of artist.collaborators) {
        if (c.artistId === artist.artistId) continue
        upsertStub.run(c.artistId, c.name, c.name.toLowerCase())
        const rolesJson = JSON.stringify(c.roles)
        const samplesJson = JSON.stringify(c.sampleGroups)
        upsertCollab.run(artist.artistId, c.artistId, rolesJson, c.sharedGroups, samplesJson, ts)
        upsertCollab.run(c.artistId, artist.artistId, rolesJson, c.sharedGroups, samplesJson, ts)
      }

      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Organically seed stub artist nodes and tag observations discovered via
   * `action=browse`, without overwriting full artist records or freshness
   * timestamps.
   */
  observeBrowseArtists(entries: ReadonlyArray<{ artistId: number; name: string; tags: readonly string[] }>): void {
    if (entries.length === 0) return
    this.db.exec('BEGIN')
    try {
      const upsertStub = this.db.prepare(`
        INSERT INTO artists (artist_id, name, name_lower)
        VALUES (?, ?, ?)
        ON CONFLICT(artist_id) DO UPDATE SET
          name = CASE WHEN artists.artist_fetched_at IS NULL THEN excluded.name ELSE artists.name END,
          name_lower = CASE WHEN artists.artist_fetched_at IS NULL THEN excluded.name_lower ELSE artists.name_lower END
      `)
      const upsertTag = this.db.prepare(`
        INSERT INTO artist_tags (artist_id, tag, count)
        VALUES (?, ?, 1)
        ON CONFLICT(artist_id, tag) DO NOTHING
      `)
      for (const entry of entries) {
        if (entry.artistId <= 0 || entry.name.trim() === '') continue
        upsertStub.run(entry.artistId, entry.name, entry.name.toLowerCase())
        for (const tag of entry.tags) {
          const norm = normalizeTag(tag)
          if (norm !== '') upsertTag.run(entry.artistId, norm)
        }
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Persist a `similar_artists` neighborhood and mark `similar_fetched_at`. */
  saveSimilarArtists(artistId: number, similar: readonly GazelleSimilarArtist[], artistName?: string): void {
    const ts = this.now()
    this.db.exec('BEGIN')
    try {
      const existing = this.getArtistById(artistId)
      if (existing === undefined) {
        const name = artistName?.trim() || `Artist #${artistId}`
        this.db.prepare(`
          INSERT INTO artists (artist_id, name, name_lower, similar_fetched_at)
          VALUES (?, ?, ?, ?)
        `).run(artistId, name, name.toLowerCase(), ts)
      } else {
        this.db.prepare('UPDATE artists SET similar_fetched_at = ? WHERE artist_id = ?').run(ts, artistId)
      }
      this.upsertSimilarListInTx(artistId, similar, ts)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private upsertSimilarListInTx(artistId: number, similar: readonly GazelleSimilarArtist[], ts: number): void {
    const upsertStub = this.db.prepare(`
      INSERT INTO artists (artist_id, name, name_lower)
      VALUES (?, ?, ?)
      ON CONFLICT(artist_id) DO UPDATE SET
        name = CASE WHEN artists.artist_fetched_at IS NULL THEN excluded.name ELSE artists.name END,
        name_lower = CASE WHEN artists.artist_fetched_at IS NULL THEN excluded.name_lower ELSE artists.name_lower END
    `)
    const upsertEdge = this.db.prepare(`
      INSERT INTO similar_edges (source_id, target_id, score, similar_id, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(source_id, target_id) DO UPDATE SET
        score = MAX(similar_edges.score, excluded.score),
        similar_id = COALESCE(excluded.similar_id, similar_edges.similar_id),
        updated_at = excluded.updated_at
    `)
    for (const s of similar) {
      if (s.artistId === artistId) continue
      upsertStub.run(s.artistId, s.name, s.name.toLowerCase())
      upsertEdge.run(artistId, s.artistId, s.score, s.similarId ?? null, ts)
      // Similarity in Gazelle is symmetric (shared SimilarID tuple); record reverse edge too.
      upsertEdge.run(s.artistId, artistId, s.score, s.similarId ?? null, ts)
    }
  }

  getSimilarNeighbors(artistId: number, limit?: number): GraphNeighborEdge[] {
    const sql = limit !== undefined
      ? `SELECT e.target_id AS artist_id, a.name AS name, e.score AS score, e.similar_id AS similar_id
         FROM similar_edges e JOIN artists a ON a.artist_id = e.target_id
         WHERE e.source_id = ? ORDER BY e.score DESC, a.name ASC LIMIT ?`
      : `SELECT e.target_id AS artist_id, a.name AS name, e.score AS score, e.similar_id AS similar_id
         FROM similar_edges e JOIN artists a ON a.artist_id = e.target_id
         WHERE e.source_id = ? ORDER BY e.score DESC, a.name ASC`
    const rows = (limit !== undefined
      ? this.db.prepare(sql).all(artistId, limit)
      : this.db.prepare(sql).all(artistId)) as Array<{
      artist_id: number
      name: string
      score: number
      similar_id: number | null
    }>
    return rows.map(r => ({
      artistId: r.artist_id,
      name: r.name,
      score: r.score,
      ...r.similar_id !== null ? { similarId: r.similar_id } : {},
    }))
  }

  getCollaborators(artistId: number, limit?: number): GraphCollabEdge[] {
    const sql = limit !== undefined
      ? `SELECT e.target_id AS artist_id, a.name AS name, e.roles_json, e.shared_groups, e.sample_groups_json
         FROM collab_edges e JOIN artists a ON a.artist_id = e.target_id
         WHERE e.source_id = ? ORDER BY e.shared_groups DESC, a.name ASC LIMIT ?`
      : `SELECT e.target_id AS artist_id, a.name AS name, e.roles_json, e.shared_groups, e.sample_groups_json
         FROM collab_edges e JOIN artists a ON a.artist_id = e.target_id
         WHERE e.source_id = ? ORDER BY e.shared_groups DESC, a.name ASC`
    const rows = (limit !== undefined
      ? this.db.prepare(sql).all(artistId, limit)
      : this.db.prepare(sql).all(artistId)) as Array<{
      artist_id: number
      name: string
      roles_json: string
      shared_groups: number
      sample_groups_json: string
    }>
    return rows.map(r => ({
      artistId: r.artist_id,
      name: r.name,
      roles: parseJson<GazelleRoleName[]>(r.roles_json, []),
      sharedGroups: r.shared_groups,
      sampleGroups: parseJson<string[]>(r.sample_groups_json, []),
    }))
  }

  getArtistTags(artistId: number): string[] {
    const rows = this.db
      .prepare('SELECT tag FROM artist_tags WHERE artist_id = ? ORDER BY count DESC, tag ASC')
      .all(artistId) as Array<{ tag: string }>
    return rows.map(r => r.tag)
  }

  /**
   * Compute 1-hop neighbor clusters (connected components with seed removed)
   * using ALL known similarity edges in the local graph store.
   */
  computeEgoClusters(seedId: number, maxNeighbors = 15): { clusters: GazelleGraphCluster[]; neighborEdgesCount: number } {
    const neighbors = this.getSimilarNeighbors(seedId, maxNeighbors)
    const neighborMap = new Map<number, GraphNeighborEdge>(neighbors.map(n => [n.artistId, n]))
    const adj = new Map<number, Set<number>>()
    for (const id of neighborMap.keys()) adj.set(id, new Set())

    let neighborEdgesCount = 0
    for (const n of neighbors) {
      for (const peer of this.getSimilarNeighbors(n.artistId)) {
        if (peer.artistId !== n.artistId && neighborMap.has(peer.artistId)) {
          if (!adj.get(n.artistId)!.has(peer.artistId)) {
            adj.get(n.artistId)!.add(peer.artistId)
            adj.get(peer.artistId)!.add(n.artistId)
            neighborEdgesCount += 1
          }
        }
      }
    }

    const visited = new Set<number>()
    const raw: Array<{ members: Array<{ artistId: number; name: string; scoreFromSeed: number }>; internalEdges: number }> = []
    for (const n of neighbors) {
      if (visited.has(n.artistId)) continue
      const queue = [n.artistId]
      visited.add(n.artistId)
      const comp: number[] = []
      while (queue.length > 0) {
        const cur = queue.shift()!
        comp.push(cur)
        for (const next of adj.get(cur) ?? []) {
          if (!visited.has(next)) {
            visited.add(next)
            queue.push(next)
          }
        }
      }
      const compSet = new Set(comp)
      let internalEdges = 0
      for (const id of comp) {
        for (const peer of adj.get(id) ?? []) {
          if (compSet.has(peer) && id < peer) internalEdges += 1
        }
      }
      const members = comp
        .map(id => {
          const item = neighborMap.get(id)!
          return { artistId: item.artistId, name: item.name, scoreFromSeed: item.score }
        })
        .sort((a, b) => b.scoreFromSeed - a.scoreFromSeed || a.name.localeCompare(b.name))
      raw.push({ members, internalEdges })
    }

    raw.sort((a, b) =>
      b.members.length - a.members.length
      || b.internalEdges - a.internalEdges
      || (b.members[0]?.scoreFromSeed ?? 0) - (a.members[0]?.scoreFromSeed ?? 0),
    )

    return {
      clusters: raw.map((c, idx) => ({ id: idx + 1, ...c })),
      neighborEdgesCount,
    }
  }

  /**
   * Deep multi-hop & multi-seed discovery over the accumulated SQLite graph.
   *
   * - Single seed: excludes seed + 1-hop neighbors (which are already in the
   *   ego clusters) and ranks artists at hops `2..depth` by path convergence
   *   and damped geometric-mean affinity.
   * - Multi-seed: excludes seeds only and prioritizes artists reachable from
   *   the highest number of seeds (e.g. bridging Artist A and Artist B).
   */
  discover(options: {
    seeds: ReadonlyArray<{ artistId: number; name: string }>
    depth: number
    tags?: readonly string[]
    limit: number
  }): GazelleDiscoveryCandidate[] {
    const { seeds, limit } = options
    const depth = Math.min(Math.max(2, options.depth), 4)
    const wantedTags = (options.tags ?? []).map(normalizeTag).filter(t => t !== '')
    const seedIds = new Set(seeds.map(s => s.artistId))
    const isSingleSeed = seeds.length === 1

    // For single seed, exclude immediate 1-hop neighbors (they appear in `clusters`).
    const singleSeedOneHop = isSingleSeed
      ? new Set(this.getSimilarNeighbors(seeds[0]!.artistId).map(n => n.artistId))
      : new Set<number>()

    interface CandidateAcc {
      artistId: number
      name: string
      minHops: number
      seedSet: Set<number>
      bridgeSet: Set<string>
      score: number
    }

    const candidates = new Map<number, CandidateAcc>()

    for (const seed of seeds) {
      // Frontier: artistId -> { strength, hops, trail }
      let frontier = new Map<number, { strength: number; hops: number; trail: string }>()
      frontier.set(seed.artistId, { strength: 1_000, hops: 0, trail: seed.name })
      const bestHopForSeed = new Map<number, number>([[seed.artistId, 0]])

      for (let hop = 1; hop <= depth; hop++) {
        const nextFrontier = new Map<number, { strength: number; hops: number; trail: string }>()
        const damp = hop === 1 ? 1.0 : Math.pow(0.75, hop - 1)

        for (const [nodeId, state] of frontier.entries()) {
          const simNeighbors = this.getSimilarNeighbors(nodeId, 30)
          for (const edge of simNeighbors) {
            if (edge.artistId === seed.artistId) continue
            const prevHop = bestHopForSeed.get(edge.artistId)
            if (prevHop !== undefined && prevHop < hop) continue

            const stepScore = Math.max(1, edge.score)
            const pathStrength = Math.round(Math.sqrt(state.strength * stepScore) * damp)
            const trail = hop === 1 ? `${seed.name} → ${edge.name}` : `${state.trail} → ${edge.name}`

            const existingNext = nextFrontier.get(edge.artistId)
            if (existingNext === undefined || pathStrength > existingNext.strength) {
              nextFrontier.set(edge.artistId, { strength: pathStrength, hops: hop, trail })
            }

            if (seedIds.has(edge.artistId)) continue
            if (isSingleSeed && (hop === 1 || singleSeedOneHop.has(edge.artistId))) continue

            let acc = candidates.get(edge.artistId)
            if (acc === undefined) {
              acc = {
                artistId: edge.artistId,
                name: edge.name,
                minHops: hop,
                seedSet: new Set(),
                bridgeSet: new Set(),
                score: 0,
              }
              candidates.set(edge.artistId, acc)
            }
            acc.minHops = Math.min(acc.minHops, hop)
            acc.seedSet.add(seed.artistId)
            const bridgeKey = `${seed.artistId}:${nodeId}`
            if (!acc.bridgeSet.has(bridgeKey)) {
              acc.bridgeSet.add(bridgeKey)
              acc.score += pathStrength
              // Keep human-readable bridge note in the set via a parallel map below? Simpler: store trail label cleanly.
            }
          }
        }

        for (const id of nextFrontier.keys()) {
          if (!bestHopForSeed.has(id)) bestHopForSeed.set(id, hop)
        }
        // Keep frontier bounded for deeper hops so SQLite traversal stays sub-millisecond.
        const sortedNext = [...nextFrontier.entries()]
          .sort((a, b) => b[1].strength - a[1].strength)
          .slice(0, 60)
        frontier = new Map(sortedNext)
      }
    }

    // Build readable bridge descriptions & apply optional tag filter.
    const results: GazelleDiscoveryCandidate[] = []
    for (const acc of candidates.values()) {
      const tags = this.getArtistTags(acc.artistId)
      if (wantedTags.length > 0) {
        const tagSet = new Set(tags)
        if (!wantedTags.some(wt => tagSet.has(wt))) continue
      }

      const viaLabels: string[] = []
      for (const key of acc.bridgeSet) {
        const [sIdStr, bIdStr] = key.split(':')
        const sId = Number(sIdStr)
        const bId = Number(bIdStr)
        const bridgeName = this.getArtistById(bId)?.name ?? `#${bId}`
        if (sId === bId) {
          viaLabels.push(bridgeName)
        } else {
          const seedName = seeds.find(s => s.artistId === sId)?.name ?? `#${sId}`
          viaLabels.push(isSingleSeed ? bridgeName : `${seedName} via ${bridgeName}`)
        }
        if (viaLabels.length >= 4) break
      }

      results.push({
        artistId: acc.artistId,
        name: acc.name,
        minHops: acc.minHops,
        seedCoverage: acc.seedSet.size,
        bridgeCount: acc.bridgeSet.size,
        score: acc.score,
        tags: tags.slice(0, 6),
        via: viaLabels,
      })
    }

    results.sort((a, b) =>
      b.seedCoverage - a.seedCoverage
      || b.bridgeCount - a.bridgeCount
      || a.minHops - b.minHops
      || b.score - a.score
      || a.name.localeCompare(b.name),
    )

    return results.slice(0, Math.max(0, limit))
  }

  /**
   * Shortest path between two artists over BOTH similarity edges and
   * role-typed collaborator edges (BFS by hop count, breaking ties by stronger
   * edge weight).
   */
  findShortestPath(fromId: number, toId: number, maxDepth = 5): GazellePathStep[] | undefined {
    if (fromId === toId) return []
    const visited = new Set<number>([fromId])
    const parent = new Map<number, GazellePathStep>()
    let currentLayer = [fromId]

    for (let depth = 1; depth <= maxDepth; depth++) {
      const nextLayer: number[] = []
      for (const cur of currentLayer) {
        const curName = this.getArtistById(cur)?.name ?? `#${cur}`

        // Check direct collaborator edges first (high semantic signal), then similarity edges.
        const collabs = this.getCollaborators(cur, 40)
        for (const c of collabs) {
          if (visited.has(c.artistId)) continue
          visited.add(c.artistId)
          parent.set(c.artistId, {
            fromId: cur,
            fromName: curName,
            toId: c.artistId,
            toName: c.name,
            relation: 'collaborator',
            roles: c.roles,
            sampleGroups: c.sampleGroups,
          })
          if (c.artistId === toId) return reconstructPath(fromId, toId, parent)
          nextLayer.push(c.artistId)
        }

        const similars = this.getSimilarNeighbors(cur, 40)
        for (const s of similars) {
          if (visited.has(s.artistId)) continue
          visited.add(s.artistId)
          parent.set(s.artistId, {
            fromId: cur,
            fromName: curName,
            toId: s.artistId,
            toName: s.name,
            relation: 'similar',
            score: s.score,
          })
          if (s.artistId === toId) return reconstructPath(fromId, toId, parent)
          nextLayer.push(s.artistId)
        }
      }
      if (nextLayer.length === 0) break
      currentLayer = nextLayer
    }
    return undefined
  }
}

function reconstructPath(fromId: number, toId: number, parent: Map<number, GazellePathStep>): GazellePathStep[] {
  const steps: GazellePathStep[] = []
  let cur = toId
  while (cur !== fromId) {
    const step = parent.get(cur)
    if (step === undefined) break
    steps.push(step)
    cur = step.fromId
  }
  steps.reverse()
  return steps
}
