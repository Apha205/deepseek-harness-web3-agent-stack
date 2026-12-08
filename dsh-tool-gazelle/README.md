# dsh-tool-gazelle

Tracker-agnostic, read-only Gazelle JSON API (`ajax.php`) plugin for DeepSeek Harness (`dsh`).

Registers **one progressive-disclosure tool** (`gazelle_music`) backed transparently by an organically growing SQLite music graph (`/data/gazelle/graph.db` in Docker). The model never reasons about local-vs-remote state or caching — every normal query quietly enriches the graph around the user's taste across restarts while respecting strict upstream rate limits.

## Tool: `gazelle_music`

Progressive disclosure over one minimal tool schema:

- **Summary (default):** `gazelle_music({ artist: "Boards of Canada" })`
  - Compact Level-1 overview: top tags, stats, short bio, top similar artists, top collaborators across all 8 Gazelle roles (`main`, `guest`, `remixer`, `composer`, `conductor`, `dj`, `producer`, `arranger`), and a one-line drill-down hint.
- **Discography:** `gazelle_music({ artist: "Boards of Canada", view: "discography", releasesOnly: true })`
  - Bounded release groups with years, release types, artist roles, formats, seeders, and snatches.
- **Graph & discovery:** `gazelle_music({ artist: "Boards of Canada", view: "graph", depth: 2, tags: ["ambient"] })`
  - Neighbor-to-neighbor 1-hop clusters plus ranked deeper recommendations (`depth` 2–4).
- **Multi-seed bridging:** `gazelle_music({ artists: ["Artist A", "Artist B"], tags: ["ambient"] })`
  - Finds artists bridging multiple seeds across the accumulated graph.
- **Artist connection:** `gazelle_music({ artist: "Artist A", connectTo: "Artist B" })`
  - Shortest similarity or collaborator path between two artists, plus shared tags and collaborators.
- **Structured catalog browse:** `gazelle_music({ year: "2026", tags: ["ambient"], releaseType: "album", sort: "snatched" })` (or `sort: "random"`)
  - Pushes `year` (exact `YYYY` or ranges like `"1995-2000"`), `taglist`, `releasetype`, and `order_by` (`snatched`, `seeders`, `time`, `year`, `random`) down to Gazelle's `action=browse`, returning grouped music releases while organically seeding observed artists/tags into `graph.db`.

Use `id:<number>` anywhere an artist string is accepted to target a specific numeric Gazelle artist ID; bare strings (including numeric band names like `"2814"`) always resolve by name.

## Installation

```sh
dsh plugin --profile <name> add /path/to/dsh-tool-gazelle
```

## Configuration

Every field is optional and falls back to environment variables:

| Config field | Environment variable | Default | Notes |
| --- | --- | --- | --- |
| `baseUrl` | `GAZELLE_BASE_URL` | `""` | Gazelle origin (and optional subpath) |
| `apiKey` | `GAZELLE_API_KEY` | `""` | Sent via `Authorization` header only; never logged or returned |
| `authScheme` | `GAZELLE_AUTH_SCHEME` | `'token'` | `'token'` (`Authorization: token <key>`) or `'raw'` (`Authorization: <key>`) |
| `graphDbPath` | `GAZELLE_GRAPH_DB_PATH` | `""` (`:memory:`) | Persistent SQLite graph DB (`/data/gazelle/graph.db` in Docker) |
| `graphTtlMs` | — | `604800000` (7d) | Freshness TTL before nodes are lazily re-fetched |
| `prowlarrDbPath` | `PROWLARR_DB_PATH` | `""` | Optional read-only fallback to a co-located Prowlarr `prowlarr.db` |
| `prowlarrIndexerName` | `GAZELLE_PROWLARR_INDEXER` | `""` | Indexer name or implementation to match in `prowlarr.db` |
| `rateLimitRequests` | — | `5` | Max outbound API requests per sliding window |
| `rateLimitWindowMs` | — | `10000` | Sliding window duration in ms |
| `minSpacingMs` | — | `250` | Minimum delay between consecutive outbound requests |
