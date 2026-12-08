# dsh-tool-gazelle

Tracker-agnostic, read-only Gazelle JSON API (`ajax.php`) tools for DeepSeek Harness (`dsh`).

Exposes Gazelle's music artist ontology and similarity graph to an agent without ever hardcoding a tracker, scraping HTML, or downloading torrents.

## Tools

With the default `toolPrefix: 'gazelle'`:

- **`gazelle_artist`** — Fetch an artist ontology by `artistId` or `artistName` (`ajax.php?action=artist`):
  - Aggregated genre tags and counts
  - Statistics (release groups, torrents, seeders, leechers, snatches, requests)
  - Weighted 1-hop similar artists
  - Collaborators grouped across all 8 Gazelle roles (`main`, `guest`, `remixer`, `composer`, `conductor`, `dj`, `producer`, `arranger`)
  - Bounded discography summary
- **`gazelle_similar_artists`** — Fetch weighted 1-hop similar artists by `artistId` or `artistName`.
- **`gazelle_artist_graph`** — Reconstruct the induced 1-hop ego-network (including neighbor-to-neighbor edges and connected-component sub-scene clusters) plus ranked 2-hop discovery candidates with explicit bridge artists.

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
| `prowlarrDbPath` | `PROWLARR_DB_PATH` | `""` | Optional read-only fallback to a co-located Prowlarr `prowlarr.db` |
| `prowlarrIndexerName` | `GAZELLE_PROWLARR_INDEXER` | `""` | Indexer name or implementation to match in `prowlarr.db` |
| `rateLimitRequests` | — | `5` | Max outbound API requests per sliding window |
| `rateLimitWindowMs` | — | `10000` | Sliding window duration in ms |
| `minSpacingMs` | — | `250` | Minimum delay between consecutive outbound requests |
| `cacheTtlMs` | — | `900000` | In-memory response cache TTL (15 minutes; `0` disables) |

### Optional Prowlarr SQLite Fallback

Prowlarr's HTTP API redacts indexer API keys (`********`), so if you run a co-located Prowlarr instance and have already configured a Gazelle indexer there, you can point `prowlarrDbPath` at `/data/prowlarr/prowlarr.db` and supply either `GAZELLE_PROWLARR_INDEXER` (matching the indexer's `Name` or `Implementation`) or `GAZELLE_BASE_URL` (matching the indexer's origin). Credentials are resolved read-only via Node's built-in `node:sqlite` and are never exposed to the model.
