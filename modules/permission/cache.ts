// Bounded cache primitives for permission's two hot read paths (P1-3): the per-user resolved
// payload map and the public-node API set. Both used to grow/expire without any ceiling.

import type { SessionPermissionPayload } from './types.js';

/** Default ceiling for resolved per-user payloads. A high-cardinality user base must not be able
 *  to grow the map without bound; 1000 entries keeps the cache useful for hot users while staying
 *  comfortably small. */
const DEFAULT_MAX_RESOLVED_ENTRIES = 1000;

/** Ceiling for the catalog-miss warning limiter (P2-1) so the limiter itself stays bounded. */
const WARN_TRACKER_CAPACITY = 1000;

/** Least-recently-used map: `get` refreshes recency, `set` evicts the oldest entry once the
 *  configured capacity is exceeded. Recency tracking is the only reason this exists instead of a
 *  plain Map - eviction must drop a cold user, not an actively-served one. */
export class LruCache<K, V> {
  readonly #max: number;
  readonly #entries = new Map<K, V>();

  constructor(max: number) {
    if (!Number.isInteger(max) || max < 1) {
      throw new TypeError('cache capacity must be a positive integer');
    }
    this.#max = max;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(key: K): V | undefined {
    const value = this.#entries.get(key);
    if (value === undefined) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    this.#entries.delete(key);
    this.#entries.set(key, value);
    while (this.#entries.size > this.#max) {
      const oldest = this.#entries.keys().next();
      if (oldest.done) break;
      this.#entries.delete(oldest.value);
    }
  }

  clear(): void {
    this.#entries.clear();
  }
}

export interface ResolvedEntry {
  readonly epoch: number;
  readonly expires: number;
  readonly payload: SessionPermissionPayload;
}

interface TtlValue<T> {
  readonly value: T;
  readonly expires: number;
}

/**
 * The read-side caches of one Permission instance, in one place so invalidation is a single call
 * rather than "remember to clear three fields". Everything here is process-local and safe to drop
 * at any time - a cold cache only costs a database read.
 */
export class PermissionReadCaches {
  readonly resolved: LruCache<string, ResolvedEntry>;
  readonly #warnedAt = new Map<string, number>();
  #publicApis: TtlValue<readonly string[]> | undefined;

  constructor(maxResolvedEntries: number) {
    this.resolved = new LruCache(maxResolvedEntries);
  }

  /** Called from every authorization write and from refreshCatalog(). */
  reset(): void {
    this.#publicApis = undefined;
    this.resolved.clear();
  }

  /** The public node's API set, cached for one TTL. Without this every public (anonymous) request
   *  paid a database read just to decide it was public - the hot path in any deployment. */
  async publicApis(
    now: number,
    ttl: number,
    load: () => Promise<readonly string[]>,
  ): Promise<readonly string[]> {
    const cached = this.#publicApis;
    if (cached && cached.expires > now) return cached.value;
    const value = Object.freeze([...(await load())]);
    this.#publicApis = { value, expires: now + ttl };
    return value;
  }

  /** Key-level rate limit for the catalog-miss warning (P2-1): at most one warning per endpoint key
   *  per window, so an attacker walking unknown paths cannot turn the log into a DoS vector. */
  shouldWarnAbout(key: string, now: number, windowMs: number): boolean {
    const lastWarned = this.#warnedAt.get(key);
    if (lastWarned !== undefined && now - lastWarned < windowMs) return false;
    if (this.#warnedAt.size >= WARN_TRACKER_CAPACITY) this.#warnedAt.clear();
    this.#warnedAt.set(key, now);
    return true;
  }
}

export { DEFAULT_MAX_RESOLVED_ENTRIES, WARN_TRACKER_CAPACITY };
