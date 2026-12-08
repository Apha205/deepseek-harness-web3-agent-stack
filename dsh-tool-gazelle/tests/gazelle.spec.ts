import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as GazellePlugin from '../src/index.ts'
import {
  decodeHtmlEntities,
  GazelleClient,
  GazelleError,
  GazelleGraphStore,
  GazelleRateLimiter,
  mapArtist,
  mapBrowseItem,
  mapSimilarArtists,
  normalizeYearFilter,
  parseArtistSelector,
  parseRetryAfterMs,
  REDACTED,
  redactText,
  resolveConfig,
  resolveFromProwlarrDb,
  stripMarkup,
  TtlCache,
} from '../src/index.ts'

const KEY = 'gazelle-secret-token-98765'

// ── Fixtures ───────────────────────────────────────────────────────────────

const artistFixtures: Record<number, Record<string, unknown>> = {
  10: {
    id: 10,
    name: 'Boards &amp; Tape',
    image: 'https://img.example/10.jpg',
    bodyBbcode: '[b]Electronic duo[/b] from [url=https://example.org]Scotland[/url]. [img]https://img.example/inline.png[/img] Warm analog synth &amp; tape loops.',
    vanityHouse: false,
    tags: [
      { name: 'electronic', count: 12 },
      { name: 'ambient', count: 9 },
      { name: 'idm', count: 15 },
    ],
    similarArtists: [
      { artistId: 20, name: 'Autechre', score: 900, similarId: 1001 },
      { artistId: 30, name: 'Aphex Twin', score: 850, similarId: 1002 },
      { artistId: 40, name: 'Stars of the Lid', score: 600, similarId: 1003 },
      { artistId: 50, name: 'Tim Hecker', score: 550, similarId: 1004 },
    ],
    statistics: {
      numGroups: 2,
      numTorrents: 4,
      numSeeders: 42,
      numLeechers: 3,
      numSnatches: 310,
      numRequests: 1,
    },
    torrentgroup: [
      {
        groupId: 501,
        groupName: 'Music Has the Right &amp; Left',
        groupYear: 1998,
        releaseType: 1,
        tags: ['idm', 'electronic', 'ambient'],
        artists: [{ id: 10, name: 'Boards &amp; Tape' }],
        extendedArtists: {
          '1': [{ id: 10, name: 'Boards &amp; Tape' }],
          '3': [{ id: 20, name: 'Autechre' }],
          '7': [{ id: 60, name: 'Studio Engineer' }],
        },
        torrent: [
          { id: 9001, format: 'FLAC', seeders: 25, snatched: 200 },
          { id: 9002, format: 'MP3', seeders: 10, snatched: 80 },
        ],
      },
      {
        groupId: 502,
        groupName: 'Midnight Remix EP',
        groupYear: 2005,
        releaseType: 5,
        tags: ['ambient', 'downtempo'],
        artists: [{ id: 70, name: 'Guest Vocalist' }],
        extendedArtists: {
          '1': [{ id: 70, name: 'Guest Vocalist' }],
          '2': [{ id: 10, name: 'Boards &amp; Tape' }],
          '3': [{ id: 10, name: 'Boards &amp; Tape' }, { id: 20, name: 'Autechre' }],
          '8': [{ id: 80, name: 'String Arranger' }],
        },
        torrent: [
          { id: 9003, format: 'FLAC', seeders: 7, snatched: 30 },
        ],
      },
    ],
  },
  100: {
    id: 100,
    name: 'Squarepusher',
    tags: [{ name: 'idm', count: 20 }, { name: 'drill.n.bass', count: 14 }],
    similarArtists: [
      { artistId: 20, name: 'Autechre', score: 800, similarId: 2002 },
      { artistId: 30, name: 'Aphex Twin', score: 900, similarId: 2004 },
      { artistId: 200, name: 'Venetian Snares', score: 780, similarId: 3001 },
    ],
    statistics: { numGroups: 1, numTorrents: 1, numSeeders: 10, numLeechers: 1, numSnatches: 50, numRequests: 0 },
    torrentgroup: [],
  },
  102: {
    id: 102,
    name: 'Brian Eno',
    tags: [{ name: 'ambient', count: 35 }, { name: 'electronic', count: 18 }],
    similarArtists: [
      { artistId: 40, name: 'Stars of the Lid', score: 650, similarId: 2006 },
      { artistId: 50, name: 'Tim Hecker', score: 600, similarId: 2007 },
      { artistId: 105, name: 'Harold Budd', score: 920, similarId: 3002 },
    ],
    statistics: { numGroups: 1, numTorrents: 1, numSeeders: 15, numLeechers: 0, numSnatches: 90, numRequests: 0 },
    torrentgroup: [],
  },
  200: {
    id: 200,
    name: 'Venetian Snares',
    tags: [{ name: 'breakcore', count: 25 }, { name: 'idm', count: 10 }],
    similarArtists: [
      { artistId: 100, name: 'Squarepusher', score: 780, similarId: 3001 },
    ],
    statistics: { numGroups: 1, numTorrents: 1, numSeeders: 8, numLeechers: 0, numSnatches: 40, numRequests: 0 },
    torrentgroup: [],
  },
}

// Snake-case payloads matching Gazelle's ArtistSimilar.php
const similarFixtures: Record<number, Array<Record<string, unknown>>> = {
  10: [
    { artist_id: 20, name: 'Autechre', score: 900, similar_id: 1001 },
    { artist_id: 30, name: 'Aphex Twin', score: 850, similar_id: 1002 },
    { artist_id: 40, name: 'Stars of the Lid', score: 600, similar_id: 1003 },
    { artist_id: 50, name: 'Tim Hecker', score: 550, similar_id: 1004 },
  ],
  20: [
    { artist_id: 10, name: 'Boards &amp; Tape', score: 900, similar_id: 1001 },
    { artist_id: 30, name: 'Aphex Twin', score: 950, similar_id: 2001 },
    { artist_id: 100, name: 'Squarepusher', score: 800, similar_id: 2002 },
    { artist_id: 101, name: 'Plaid', score: 700, similar_id: 2003 },
  ],
  30: [
    { artist_id: 10, name: 'Boards &amp; Tape', score: 850, similar_id: 1002 },
    { artist_id: 20, name: 'Autechre', score: 950, similar_id: 2001 },
    { artist_id: 100, name: 'Squarepusher', score: 900, similar_id: 2004 },
  ],
  40: [
    { artist_id: 50, name: 'Tim Hecker', score: 750, similar_id: 2005 },
    { artist_id: 102, name: 'Brian Eno', score: 650, similar_id: 2006 },
  ],
  50: [
    { artist_id: 40, name: 'Stars of the Lid', score: 750, similar_id: 2005 },
    { artist_id: 102, name: 'Brian Eno', score: 600, similar_id: 2007 },
  ],
  100: [
    { artist_id: 20, name: 'Autechre', score: 800, similar_id: 2002 },
    { artist_id: 30, name: 'Aphex Twin', score: 900, similar_id: 2004 },
    { artist_id: 200, name: 'Venetian Snares', score: 780, similar_id: 3001 },
  ],
  102: [
    { artist_id: 40, name: 'Stars of the Lid', score: 650, similar_id: 2006 },
    { artist_id: 50, name: 'Tim Hecker', score: 600, similar_id: 2007 },
    { artist_id: 105, name: 'Harold Budd', score: 920, similar_id: 3002 },
  ],
}

// ── Fake Gazelle server ────────────────────────────────────────────────────

let server: Server
let baseUrl: string
let requests: IncomingMessage[] = []
let expectedAuthHeader = `token ${KEY}`
let failWith: { status: number; body: string; headers?: Record<string, string> } | undefined
let failNeighborId: number | undefined

const tempDirs: string[] = []
function makeTempDir(prefix = 'dsh-gazelle-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(req)
    if (req.headers.authorization !== expectedAuthHeader) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'failure', error: 'unauthorized' }))
      return
    }
    if (failWith !== undefined) {
      res.writeHead(failWith.status, { 'content-type': 'application/json', ...failWith.headers })
      res.end(failWith.body)
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/ajax.php') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'failure', error: 'not found' }))
      return
    }

    const action = url.searchParams.get('action')
    if (action === 'artist') {
      const idParam = url.searchParams.get('id')
      const nameParam = url.searchParams.get('artistname')
      let found: Record<string, unknown> | undefined
      if (idParam !== null) {
        found = artistFixtures[Number(idParam)]
      } else if (nameParam !== null) {
        const lower = nameParam.toLowerCase()
        found = Object.values(artistFixtures).find(a => decodeHtmlEntities(String(a.name)).toLowerCase() === lower)
      }
      if (found === undefined) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ status: 'failure', error: idParam !== null ? 'bad id' : 'bad artistname' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'success', response: found }))
      return
    }

    if (action === 'similar_artists') {
      const id = Number(url.searchParams.get('id') ?? '0')
      if (failNeighborId !== undefined && id === failNeighborId) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ status: 'failure', error: 'temporary upstream error' }))
        return
      }
      const list = similarFixtures[id]
      if (list === undefined) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ status: 'failure', error: 'missing artist id' }))
        return
      }
      const limit = Number(url.searchParams.get('limit') ?? '50')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'success', response: list.slice(0, limit) }))
      return
    }

    if (action === 'browse') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        status: 'success',
        response: {
          currentPage: Number(url.searchParams.get('page') ?? '1'),
          pages: 3,
          results: [
            {
              groupId: 8001,
              groupName: 'Glass Horizon &amp; Echoes',
              artist: 'New 2026 Artist',
              groupYear: 2026,
              releaseType: 'Album',
              tags: ['ambient', 'electronic'],
              totalSnatched: 420,
              totalSeeders: 85,
              torrents: [
                { torrentId: 7001, format: 'FLAC', seeders: 60, snatches: 300, artists: [{ id: 888, name: 'New 2026 Artist' }] },
                { torrentId: 7002, format: 'MP3', seeders: 25, snatches: 120, artists: [{ id: 888, name: 'New 2026 Artist' }] },
              ],
            },
          ],
        },
      }))
      return
    }

    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ status: 'failure', error: 'unknown action' }))
  })

  const address = await new Promise<AddressInfo>((resolve) => {
    server.listen(0, '127.0.0.1', () => { resolve(server.address() as AddressInfo) })
  })
  baseUrl = `http://127.0.0.1:${String(address.port)}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
})

afterEach(() => {
  requests = []
  expectedAuthHeader = `token ${KEY}`
  failWith = undefined
  failNeighborId = undefined
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

// ── Harness mount ──────────────────────────────────────────────────────────

async function mount(config: GazellePlugin.Config = {}) {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  const fork = await ctx.plugin(GazellePlugin, {
    baseUrl,
    apiKey: KEY,
    minSpacingMs: 0,
    rateLimitRequests: 100,
    rateLimitWindowMs: 1_000,
    ...config,
  })
  let n = 0
  const call = async (name: string, args: unknown) => {
    const batch = await ctx.tools.execute({
      signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: ToolCallId(`g${++n}`), name, arguments: JSON.stringify(args) }],
    })
    return batch.results[0]!.result
  }
  return { ctx, call, dispose: () => fork.dispose() }
}

function textOf(result: { content: readonly { type: string; text?: string }[] }): string {
  return result.content.map(block => block.text ?? '').join('')
}

// ── Unit tests ─────────────────────────────────────────────────────────────

describe('selector parsing, text hygiene, and redaction', () => {
  it('distinguishes id:<number> from numeric artist names like "2814"', () => {
    expect(parseArtistSelector('id:10')).toEqual({ artistId: 10 })
    expect(parseArtistSelector('ID:42')).toEqual({ artistId: 42 })
    expect(parseArtistSelector('2814')).toEqual({ artistName: '2814' })
    expect(parseArtistSelector(' Boards of Canada ')).toEqual({ artistName: 'Boards of Canada' })
    expect(() => parseArtistSelector('   ')).toThrow(GazelleError)
  })

  it('decodes HTML entities, strips BBCode/HTML, and redacts keys', () => {
    expect(decodeHtmlEntities('Simon &amp; Garfunkel &#039;Live&#x27; &quot;69&quot;')).toBe(`Simon & Garfunkel 'Live' "69"`)
    expect(stripMarkup('[b]Hello[/b] [img]http://x/y.png[/img] <br/>World &amp; Friends', 20)).toBe('Hello\nWorld & Frien…')
    expect(stripMarkup('   ')).toBeUndefined()
    expect(redactText(`Header token ${KEY} failed`, KEY)).toBe(`Header token ${REDACTED} failed`)
  })
})

describe('rate limiter and TTL cache', () => {
  it('enforces sliding window, minimum spacing, and 429 backoff deterministically', async () => {
    let clock = 1_000
    const sleeps: number[] = []
    const limiter = new GazelleRateLimiter({
      maxRequests: 2,
      windowMs: 1_000,
      minSpacingMs: 100,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms)
        clock += ms
      },
    })

    await limiter.acquire()
    await limiter.acquire()
    await limiter.acquire()
    limiter.backoff(500)
    await limiter.acquire()

    expect(sleeps).toEqual([100, 900, 500])
  })

  it('aborts immediately when signal cancels during wait', async () => {
    const ac = new AbortController()
    const limiter = new GazelleRateLimiter({ maxRequests: 1, windowMs: 60_000, minSpacingMs: 0 })
    await limiter.acquire()
    const pending = limiter.acquire(ac.signal)
    ac.abort(new Error('user-cancel'))
    await expect(pending).rejects.toThrow('user-cancel')
  })

  it('parses Retry-After and evicts expired/LRU cache entries', () => {
    expect(parseRetryAfterMs('12')).toBe(12_000)
    expect(parseRetryAfterMs('999', 0, 60_000)).toBe(60_000)
    expect(parseRetryAfterMs(new Date(15_000).toUTCString(), 10_000)).toBe(5_000)

    let clock = 0
    const cache = new TtlCache<string>({ ttlMs: 1_000, maxEntries: 2, now: () => clock })
    cache.set('a', '1')
    cache.set('b', '2')
    expect(cache.get('a')).toBe('1')
    cache.set('c', '3')
    expect(cache.get('b')).toBeUndefined()
    clock = 1_000
    expect(cache.get('a')).toBeUndefined()
  })
})

describe('ontology mapping & persistent SQLite graph store', () => {
  it('maps all 8 Gazelle roles, collaborators, tags, and discography cleanly', () => {
    const artist = mapArtist(artistFixtures[10] as never)
    expect(artist).toBeDefined()
    expect(artist!.name).toBe('Boards & Tape')
    expect(artist!.tags.map(t => t.name)).toEqual(['idm', 'electronic', 'ambient'])
    expect(artist!.collaborators.map(c => ({ name: c.name, roles: c.roles, sharedGroups: c.sharedGroups }))).toEqual([
      { name: 'Autechre', roles: ['remixer'], sharedGroups: 2 },
      { name: 'Guest Vocalist', roles: ['main'], sharedGroups: 1 },
      { name: 'String Arranger', roles: ['arranger'], sharedGroups: 1 },
      { name: 'Studio Engineer', roles: ['producer'], sharedGroups: 1 },
    ])
    expect(artist!.releases.map(r => ({ name: r.groupName, roles: r.artistRoles, type: r.releaseTypeName }))).toEqual([
      { name: 'Midnight Remix EP', roles: ['guest', 'remixer'], type: 'EP' },
      { name: 'Music Has the Right & Left', roles: ['main'], type: 'Album' },
    ])
    expect(mapSimilarArtists(similarFixtures[20] as never, 2)).toEqual([
      { artistId: 30, name: 'Aphex Twin', score: 950, similarId: 2001 },
      { artistId: 10, name: 'Boards & Tape', score: 900, similarId: 1001 },
    ])
  })

  it('grows organically on disk across client restarts with zero duplicate API calls', async () => {
    const dbPath = join(makeTempDir('dsh-gazelle-db-'), 'graph.db')

    // Session 1: explore Boards & Tape (populates SQLite with 1-hop + neighbor edges).
    const client1 = new GazelleClient({
      baseUrl,
      apiKey: KEY,
      timeoutMs: 5_000,
      graphDbPath: dbPath,
      minSpacingMs: 0,
    })
    const graph1 = await client1.exploreGraph({ seeds: [{ artistName: 'Boards & Tape' }], depth: 2 })
    expect(graph1.clusters).toHaveLength(2)
    expect(graph1.clusters[0]!.members.map(m => m.name)).toEqual(['Autechre', 'Aphex Twin'])
    expect(graph1.clusters[1]!.members.map(m => m.name)).toEqual(['Stars of the Lid', 'Tim Hecker'])
    expect(graph1.recommendations.map(r => r.name)).toEqual(['Squarepusher', 'Brian Eno', 'Plaid'])
    expect(requests.length).toBe(5) // 1 seed artist + 4 neighbors
    client1.close()

    // Session 2 (simulated restart): open same graph.db and answer summary, discography, and graph with ZERO HTTP calls!
    requests = []
    const client2 = new GazelleClient({
      baseUrl,
      apiKey: KEY,
      timeoutMs: 5_000,
      graphDbPath: dbPath,
      minSpacingMs: 0,
    })
    const artist = await client2.getArtist({ artistName: 'Boards & Tape', releasesOnly: true })
    expect(artist.releases.map(r => r.groupName)).toEqual(['Music Has the Right & Left'])

    const graph2 = await client2.exploreGraph({ seeds: [{ artistId: 10 }], depth: 2 })
    expect(graph2.clusters).toHaveLength(2)
    expect(graph2.recommendations[0]!.name).toBe('Squarepusher')
    expect(requests).toHaveLength(0) // 100% served transparently from persisted SQLite!
    client2.close()
  })

  it('supports multi-seed bridging discovery, tag filtering, and shortest paths (collaborator + similarity)', async () => {
    const store = new GazelleGraphStore({ dbPath: ':memory:' })
    const client = new GazelleClient({
      baseUrl,
      apiKey: KEY,
      timeoutMs: 5_000,
      graphStore: store,
      minSpacingMs: 0,
      rateLimitRequests: 100,
      rateLimitWindowMs: 1_000,
    })

    // Seed Boards & Tape + Brian Eno; Stars of the Lid and Tim Hecker bridge both seeds!
    const multi = await client.exploreGraph({
      seeds: [{ artistName: 'Boards & Tape' }, { artistName: 'Brian Eno' }],
      depth: 2,
    })
    const topBridges = multi.recommendations.filter(r => r.seedCoverage === 2).map(r => r.name)
    expect(topBridges).toContain('Stars of the Lid')
    expect(topBridges).toContain('Tim Hecker')

    // Tag-filtered discovery after Squarepusher & Brian Eno tags are known in SQLite.
    await client.getArtist({ artistName: 'Squarepusher' })
    const ambientOnly = await client.exploreGraph({
      seeds: [{ artistName: 'Boards & Tape' }],
      depth: 2,
      tags: ['ambient'],
    })
    expect(ambientOnly.recommendations.map(r => r.name)).toContain('Brian Eno')
    expect(ambientOnly.recommendations.map(r => r.name)).not.toContain('Squarepusher')

    // Shortest path: Boards & Tape (10) -> Autechre (20) -> Squarepusher (100) -> Venetian Snares (200)
    const conn = await client.connectArtists({
      from: { artistName: 'Boards & Tape' },
      to: { artistName: 'Venetian Snares' },
    })
    expect(conn.connected).toBe(true)
    expect(conn.path.length).toBe(3)
    expect(conn.path[0]!.relation).toBe('collaborator') // prefers direct collaborator edge (10 -> 20)
    expect(conn.sharedTags).toContain('idm')

    // Structured browse organically seeds observed artists & tags into SQLite without overwriting full records.
    const browse = await client.browseReleases({ year: '2026', tags: ['ambient'], releaseType: 'album', sort: 'random' })
    expect(browse.results).toHaveLength(1)
    expect(store.getArtistById(888)?.name).toBe('New 2026 Artist')
    expect(store.getArtistTags(888)).toEqual(['ambient', 'electronic'])
    store.close()
  })

  it('lazily refreshes nodes once graphTtlMs expires', async () => {
    let clock = 1_000
    const client = new GazelleClient({
      baseUrl,
      apiKey: KEY,
      timeoutMs: 5_000,
      graphTtlMs: 10_000,
      minSpacingMs: 0,
      now: () => clock,
    })
    await client.getArtist({ artistId: 10 })
    expect(requests).toHaveLength(1)

    clock = 5_000 // still fresh
    await client.getArtist({ artistId: 10 })
    expect(requests).toHaveLength(1)

    clock = 20_000 // expired -> transparent refresh
    await client.getArtist({ artistId: 10 })
    expect(requests).toHaveLength(2)
    client.close()
  })
})

describe('optional Prowlarr SQLite credential fallback', () => {
  function createFakeProwlarrDb(): string {
    const dir = makeTempDir('dsh-gazelle-prowlarr-')
    const dbPath = join(dir, 'prowlarr.db')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE Indexers (Id INTEGER PRIMARY KEY, Name TEXT, Implementation TEXT, Settings TEXT)')
    db.prepare('INSERT INTO Indexers (Name, Implementation, Settings) VALUES (?, ?, ?)').run(
      'MyMusicGazelle',
      'GenericGazelle',
      JSON.stringify({ baseUrl, apikey: KEY }),
    )
    db.close()
    return dbPath
  }

  it('resolves credentials read-only by indexer name or baseUrl origin without hardcoding tracker names', async () => {
    const dbPath = createFakeProwlarrDb()
    expect(resolveFromProwlarrDb({ dbPath, indexerName: 'mymusicgazelle' })).toEqual({
      baseUrl,
      apiKey: KEY,
      indexerName: 'MyMusicGazelle',
    })
    expect(resolveFromProwlarrDb({ dbPath, baseUrl: `${baseUrl}/` })).toEqual({
      baseUrl: `${baseUrl}/`,
      apiKey: KEY,
      indexerName: 'MyMusicGazelle',
    })
    expect(resolveFromProwlarrDb({ dbPath })).toBeUndefined()

    const client = new GazelleClient({
      baseUrl: '',
      apiKey: '',
      timeoutMs: 5_000,
      prowlarrDbPath: dbPath,
      prowlarrIndexerName: 'MyMusicGazelle',
      minSpacingMs: 0,
    })
    expect(client.configured()).toBe(true)
    const artist = await client.getArtist({ artistId: 10 })
    expect(artist.name).toBe('Boards & Tape')
    client.close()
  })
})

describe('GazelleClient HTTP & error semantics', () => {
  it('supports raw Authorization header scheme and classifies 429/401/not-found without leaking key', async () => {
    expectedAuthHeader = KEY
    const rawClient = new GazelleClient({
      baseUrl,
      apiKey: KEY,
      authScheme: 'raw',
      timeoutMs: 5_000,
      minSpacingMs: 0,
    })
    const artist = await rawClient.getArtist({ artistName: 'Boards & Tape' })
    expect(artist.artistId).toBe(10)
    expect(requests[0]?.headers.authorization).toBe(KEY)
    rawClient.close()

    expectedAuthHeader = `token ${KEY}`
    const rateClient = new GazelleClient({ baseUrl, apiKey: KEY, timeoutMs: 5_000, minSpacingMs: 0 })
    failWith = { status: 429, body: '{}', headers: { 'retry-after': '7' } }
    await expect(rateClient.getArtist({ artistId: 10 })).rejects.toMatchObject({
      code: 'GAZELLE_RATE_LIMITED',
      status: 429,
      retryAfterMs: 7_000,
    })
    rateClient.close()

    const errClient = new GazelleClient({ baseUrl, apiKey: KEY, timeoutMs: 5_000, minSpacingMs: 0 })
    failWith = { status: 401, body: JSON.stringify({ status: 'failure', error: `bad key ${KEY}` }) }
    try {
      await errClient.getArtist({ artistId: 10 })
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(GazelleError)
      expect((err as GazelleError).code).toBe('GAZELLE_UNAUTHORIZED')
      expect((err as GazelleError).message).not.toContain(KEY)
    }

    failWith = undefined
    await expect(errClient.getArtist({ artistId: 99999 })).rejects.toMatchObject({ code: 'GAZELLE_NOT_FOUND' })
    errClient.close()
  })
})

describe('single progressive-disclosure tool (Cordis / DSH integration)', () => {
  it('resolves environment fallbacks including GAZELLE_GRAPH_DB_PATH', () => {
    const resolved = resolveConfig({}, (name) => ({
      GAZELLE_BASE_URL: 'https://gazelle.example',
      GAZELLE_API_KEY: 'k123',
      GAZELLE_AUTH_SCHEME: 'raw',
      PROWLARR_DB_PATH: '/data/prowlarr/prowlarr.db',
      GAZELLE_PROWLARR_INDEXER: 'MusicIndexer',
      GAZELLE_GRAPH_DB_PATH: '/data/gazelle/graph.db',
    }[name]))
    expect(resolved.baseUrl).toBe('https://gazelle.example')
    expect(resolved.apiKey).toBe('k123')
    expect(resolved.authScheme).toBe('raw')
    expect(resolved.graphDbPath).toBe('/data/gazelle/graph.db')
  })

  it('registers exactly ONE tool (gazelle_music) and progressively discloses summary, discography, graph, and connections', async () => {
    const { ctx, call, dispose } = await mount()
    const registered = ctx.tools.getAll().map(t => t.name)
    expect(registered).toEqual(['gazelle_music'])

    // Level 1: compact summary (omits discography dump, includes drill-down hint)
    const summary = await call('gazelle_music', { artist: 'Boards & Tape' })
    expect(summary.isError).toBeFalsy()
    const summaryText = textOf(summary)
    expect(summaryText).toContain('Boards & Tape (id:10)')
    expect(summaryText).toContain('Autechre (id:20) [remixer]')
    expect(summaryText).toContain('view="discography"')
    expect(summaryText).not.toContain('groupId: 501')
    expect(requests).toHaveLength(1)

    // Level 2: discography drill-down (served from SQLite with ZERO extra HTTP requests!)
    const disco = await call('gazelle_music', { artist: 'Boards & Tape', view: 'discography', releasesOnly: true })
    expect(disco.isError).toBeFalsy()
    const discoText = textOf(disco)
    expect(discoText).toContain('Music Has the Right & Left')
    expect(discoText).not.toContain('Midnight Remix EP')
    expect(requests).toHaveLength(1)

    // Level 3: graph drill-down (clusters + deeper recommendations, no cache/local-remote jargon)
    const graph = await call('gazelle_music', { artist: 'id:10', view: 'graph', depth: 2 })
    expect(graph.isError).toBeFalsy()
    const graphText = textOf(graph)
    expect(graphText).toContain('1-hop clusters (2')
    expect(graphText).toContain('Squarepusher')
    expect(graphText).toContain('Brian Eno')
    expect(graphText).not.toContain(KEY)

    // Level 4: artist connection path
    const conn = await call('gazelle_music', { artist: 'Boards & Tape', connectTo: 'Brian Eno' })
    expect(conn.isError).toBeFalsy()
    const connText = textOf(conn)
    expect(connText).toContain('Shortest path (2 hop(s))')
    expect(connText).toContain('Shared tags: ambient, electronic')

    // Level 5: structured catalog browse (taglist + year + releasetype + order_by pushed to server)
    requests = []
    const browse = await call('gazelle_music', {
      year: '2026',
      tags: ['ambient', 'electronic'],
      releaseType: 'album',
      sort: 'snatched',
      limit: 5,
    })
    expect(browse.isError).toBeFalsy()
    const browseText = textOf(browse)
    expect(browseText).toContain('New 2026 Artist (id:888) — Glass Horizon & Echoes [2026, Album')
    expect(browseText).toContain('snatches: 420')
    expect(browseText).toContain('prowlarr_search')

    const browseUrl = new URL(requests[0]!.url ?? '/', 'http://127.0.0.1')
    expect(browseUrl.searchParams.get('action')).toBe('browse')
    expect(browseUrl.searchParams.get('year')).toBe('2026')
    expect(browseUrl.searchParams.get('taglist')).toBe('ambient,electronic')
    expect(browseUrl.searchParams.get('tags_type')).toBe('1')
    expect(browseUrl.searchParams.get('releasetype')).toBe('1')
    expect(browseUrl.searchParams.get('order_by')).toBe('snatched')
    expect(browseUrl.searchParams.get('filter_cat[1]')).toBe('1')

    // Year range validation + mapBrowseItem
    expect(normalizeYearFilter('1995-2000')).toBe('1995-2000')
    expect(normalizeYearFilter('2020-')).toBe('2020-')
    expect(() => normalizeYearFilter('last year')).toThrow(GazelleError)
    expect(mapBrowseItem({ groupId: 1, groupName: 'X' })?.group.groupName).toBe('X')

    // Validation & unconfigured error handling
    const bad = await call('gazelle_music', {})
    expect(bad.isError).toBe(true)

    await dispose()
  })

  it('reports GAZELLE_NOT_CONFIGURED cleanly when unconfigured', async () => {
    const { call, dispose } = await mount({ baseUrl: '', apiKey: '' })
    const res = await call('gazelle_music', { artist: 'Boards & Tape' })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toContain('Gazelle is not configured')
    await dispose()
  })
})
