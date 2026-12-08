/**
 * Optional read-only credential discovery from a local Prowlarr SQLite database
 * (`prowlarr.db`).
 *
 * Prowlarr's HTTP REST API masks API keys (`********`), so when a user has
 * already added a Gazelle-based indexer in a co-located Prowlarr instance, this
 * helper can read the unmasked `Settings` JSON from `Indexers` in read-only
 * mode — avoiding duplicate API key configuration without ever touching or
 * modifying Prowlarr.
 *
 * Completely tracker-agnostic: matches strictly by an explicitly configured
 * `indexerName` (against `Name` or `Implementation`) or by matching the origin
 * of an explicitly configured `baseUrl`. Never hardcodes any tracker name.
 *
 * @module dsh-tool-gazelle/prowlarr-db
 */

import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

export interface ProwlarrDbLookupOptions {
  /** Path to Prowlarr's SQLite database (e.g. `/data/prowlarr/prowlarr.db`). */
  dbPath: string
  /** Optional case-insensitive indexer name or implementation to match. */
  indexerName?: string
  /** Optional Gazelle base URL whose origin must match `Settings.baseUrl`. */
  baseUrl?: string
}

export interface ResolvedProwlarrCredentials {
  baseUrl: string
  apiKey: string
  indexerName: string
}

interface IndexerRow {
  Name?: unknown
  Implementation?: unknown
  Settings?: unknown
}

function originOf(value: string): string | undefined {
  try {
    return new URL(value).origin.toLowerCase()
  } catch {
    return undefined
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Inspect `Indexers` in a local Prowlarr SQLite database in read-only mode to
 * find an API key (and base URL) for a matching indexer.
 *
 * Returns `undefined` when the DB is missing, unreadable, has no matching row,
 * or neither `indexerName` nor `baseUrl` was provided to identify a row.
 */
export function resolveFromProwlarrDb(options: ProwlarrDbLookupOptions): ResolvedProwlarrCredentials | undefined {
  const dbPath = options.dbPath.trim()
  if (dbPath === '' || !existsSync(dbPath)) return undefined

  const wantedName = options.indexerName?.trim().toLowerCase() ?? ''
  const wantedOrigin = options.baseUrl !== undefined ? originOf(options.baseUrl) : undefined
  // Require an explicit selector so we never grab an unrelated indexer's key.
  if (wantedName === '' && wantedOrigin === undefined) return undefined

  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db.prepare('SELECT Name, Implementation, Settings FROM Indexers').all() as IndexerRow[]
    for (const row of rows) {
      const name = nonEmptyString(row.Name) ?? ''
      const impl = nonEmptyString(row.Implementation) ?? ''
      const rawSettings = nonEmptyString(row.Settings)
      if (rawSettings === undefined) continue

      let parsed: Record<string, unknown>
      try {
        const candidate = JSON.parse(rawSettings) as unknown
        if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) continue
        parsed = candidate as Record<string, unknown>
      } catch {
        continue
      }

      const apiKey = nonEmptyString(parsed.apikey) ?? nonEmptyString(parsed.apiKey)
      if (apiKey === undefined) continue

      const rowBaseUrl = nonEmptyString(parsed.baseUrl) ?? nonEmptyString(parsed.base_url)

      const nameMatches = wantedName !== '' && (
        name.toLowerCase() === wantedName || impl.toLowerCase() === wantedName
      )
      const originMatches = wantedOrigin !== undefined && rowBaseUrl !== undefined
        && originOf(rowBaseUrl) === wantedOrigin

      if (!nameMatches && !originMatches) continue

      const resolvedBaseUrl = options.baseUrl !== undefined && options.baseUrl.trim() !== ''
        ? options.baseUrl.trim()
        : rowBaseUrl
      if (resolvedBaseUrl === undefined || !URL.canParse(resolvedBaseUrl)) continue

      return {
        baseUrl: resolvedBaseUrl,
        apiKey,
        indexerName: name || impl || 'unknown',
      }
    }
    return undefined
  } catch {
    return undefined
  } finally {
    try {
      db?.close()
    } catch {
      // ignore close errors on read-only handle
    }
  }
}
