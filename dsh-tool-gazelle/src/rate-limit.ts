/**
 * Conservative rate limiter and bounded in-memory TTL cache for Gazelle API
 * requests.
 *
 * Standard Gazelle deployments enforce strict per-user API rate limits (often
 * 5 requests per 10 seconds). Because ego-network traversal fans out across
 * multiple neighbor lookups, every outbound request passes through a
 * token-bucket + minimum-spacing gate and shares a TTL cache so repeated
 * lookups cost zero API quota.
 *
 * @module dsh-tool-gazelle/rate-limit
 */

export interface RateLimiterOptions {
  /** Maximum requests allowed per sliding window (default 5). */
  maxRequests: number
  /** Window duration in milliseconds (default 10_000). */
  windowMs: number
  /** Minimum delay between consecutive outbound requests in milliseconds (default 250). */
  minSpacingMs?: number
  /** Injectable clock for deterministic tests. */
  now?: () => number
  /** Injectable sleep for deterministic tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** Abort-aware timer sleep. Rejects with `signal.reason` if aborted mid-wait. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted === true) return Promise.reject(signal.reason ?? new Error('Aborted'))
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('Aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    // Do not keep Node alive solely for a pending rate-limit timer.
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Sliding-window + minimum-spacing rate limiter with server-driven backoff
 * (`Retry-After` on HTTP 429). Serializes waiters in FIFO order so concurrent
 * calls never stampede the upstream Gazelle instance.
 */
export class GazelleRateLimiter {
  private readonly maxRequests: number
  private readonly windowMs: number
  private readonly minSpacingMs: number
  private readonly now: () => number
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly timestamps: number[] = []
  private blockedUntil = 0
  private queue: Promise<void> = Promise.resolve()

  constructor(options: RateLimiterOptions) {
    this.maxRequests = Math.max(1, Math.floor(options.maxRequests))
    this.windowMs = Math.max(1, Math.floor(options.windowMs))
    this.minSpacingMs = Math.max(0, Math.floor(options.minSpacingMs ?? 250))
    this.now = options.now ?? (() => Date.now())
    this.sleep = options.sleep ?? abortableSleep
  }

  /** Record a server-requested cooldown (e.g. from `429 Too Many Requests`). */
  backoff(delayMs: number): void {
    const target = this.now() + Math.max(0, Math.floor(delayMs))
    if (target > this.blockedUntil) this.blockedUntil = target
  }

  /**
   * Wait until one request slot is available, then reserve it.
   * Rejects immediately if `signal` aborts while queued or sleeping.
   */
  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) {
      return Promise.reject(signal.reason ?? new Error('Aborted'))
    }
    const task = this.queue.then(() => this.acquireInternal(signal))
    // Keep the internal chain alive even if one waiter aborts.
    this.queue = task.catch(() => {})
    return task
  }

  private async acquireInternal(signal?: AbortSignal): Promise<void> {
    while (true) {
      if (signal?.aborted === true) {
        throw signal.reason ?? new Error('Aborted')
      }
      const current = this.now()
      // Drop timestamps outside the sliding window.
      while (this.timestamps.length > 0 && current - this.timestamps[0]! >= this.windowMs) {
        this.timestamps.shift()
      }

      let waitMs = 0
      if (this.blockedUntil > current) {
        waitMs = Math.max(waitMs, this.blockedUntil - current)
      }
      if (this.timestamps.length >= this.maxRequests) {
        const oldest = this.timestamps[0]!
        waitMs = Math.max(waitMs, oldest + this.windowMs - current)
      }
      if (this.minSpacingMs > 0 && this.timestamps.length > 0) {
        const newest = this.timestamps[this.timestamps.length - 1]!
        waitMs = Math.max(waitMs, newest + this.minSpacingMs - current)
      }

      if (waitMs <= 0) {
        this.timestamps.push(current)
        return
      }
      await this.sleep(waitMs, signal)
    }
  }
}

/**
 * Parse an HTTP `Retry-After` header value into milliseconds, clamped to
 * `[0, maxMs]`. Returns `undefined` when absent or unparseable.
 */
export function parseRetryAfterMs(header: string | null | undefined, nowMs = Date.now(), maxMs = 60_000): number | undefined {
  if (header === null || header === undefined) return undefined
  const trimmed = header.trim()
  if (trimmed === '') return undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed)
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.ceil(seconds * 1_000), maxMs)
    }
  }
  const dateMs = Date.parse(trimmed)
  if (!Number.isNaN(dateMs)) {
    return Math.min(Math.max(0, dateMs - nowMs), maxMs)
  }
  return undefined
}

interface CacheEntry<V> {
  value: V
  expiresAt: number
}

/**
 * Bounded LRU-ish in-memory TTL cache.
 * Insertion-order eviction via Map keeps memory bounded for long-lived agent
 * sessions while dramatically reducing Gazelle API usage during graph exploration.
 */
export class TtlCache<V> {
  private readonly store = new Map<string, CacheEntry<V>>()
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly now: () => number

  constructor(options: { ttlMs: number; maxEntries?: number; now?: () => number }) {
    this.ttlMs = Math.max(0, Math.floor(options.ttlMs))
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? 512))
    this.now = options.now ?? (() => Date.now())
  }

  get(key: string): V | undefined {
    if (this.ttlMs === 0) return undefined
    const entry = this.store.get(key)
    if (entry === undefined) return undefined
    if (this.now() >= entry.expiresAt) {
      this.store.delete(key)
      return undefined
    }
    // Refresh recency for LRU eviction.
    this.store.delete(key)
    this.store.set(key, entry)
    return entry.value
  }

  set(key: string, value: V): void {
    if (this.ttlMs === 0) return
    if (this.store.has(key)) this.store.delete(key)
    this.store.set(key, { value, expiresAt: this.now() + this.ttlMs })
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next().value
      if (oldest === undefined) break
      this.store.delete(oldest)
    }
  }

  clear(): void {
    this.store.clear()
  }

  get size(): number {
    return this.store.size
  }
}
