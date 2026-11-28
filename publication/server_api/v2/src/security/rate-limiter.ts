/**
 * Per-IP token bucket — the API's defense against one caller monopolizing the published
 * database. Each client starts with `RATE_LIMIT_RPM` tokens, spends one per request, and gets
 * a full refill each 60-second window; an empty bucket answers `429`.
 *
 * Work is charged where it is DONE, not where it is requested: `POST /batch` runs up to 20
 * queries behind a single HTTP request, so it pays for all of them (chargeRateLimit) rather
 * than one. Otherwise batching would be a 20× amplifier on the database, and the limit would
 * mean nothing to anyone willing to wrap their reads in it.
 *
 * Identity comes from security/client-ip.ts, which is the only thing that knows whether the
 * forwarding headers may be believed. Getting THAT wrong silently degrades this whole module
 * into one global bucket — see the note in that file. The address is then reduced to a
 * bucket key by security/rate-limit-key.ts: canonical, IPv4-mapped collapsed, and IPv6
 * grouped by network (RATE_LIMIT_IPV6_PREFIX, default /64) — one address is not one client
 * on IPv6 (RCD-25). The map is capped (RATE_LIMIT_MAX_BUCKETS; see createRateLimiter).
 *
 * State is process-local and in-memory: a restart forgives everyone, and a horizontally scaled
 * deployment limits per instance. Both are acceptable for a read-only public API whose
 * expensive resource (the DB) is bounded anyway; a shared store would be the fix if that
 * changes.
 */

import { config } from '../config';
import { RateLimitError } from '../errors';
import { clientIp } from './client-ip';
import { rateLimitKey } from './rate-limit-key';

interface TokenBucket {
  tokens: number;
  lastRefill: number;
}

export interface RateLimiterOptions {
  /** Tokens per bucket per window (RATE_LIMIT_RPM). */
  maxTokens: number;
  /** Most buckets held at once (RATE_LIMIT_MAX_BUCKETS) — the memory bound. */
  maxBuckets: number;
  /** IPv6 network length that is ONE client (RATE_LIMIT_IPV6_PREFIX). */
  ipv6Prefix: number;
}

export interface RateLimiter {
  check(req: Request): void;
  charge(req: Request, count: number): void;
  sweep(): void;
  size(): number;
}

const REFILL_INTERVAL = 60000;

/**
 * Credit the windows that elapsed since the last refill. A bucket idle for a whole window
 * comes back FULL — which is also why the sweep may drop it: see isReclaimable.
 */
function refillBucket(bucket: TokenBucket, maxTokens: number, now: number): void {
  const elapsed = now - bucket.lastRefill;

  if (elapsed >= REFILL_INTERVAL) {
    const refills = Math.floor(elapsed / REFILL_INTERVAL);
    bucket.tokens = Math.min(maxTokens, bucket.tokens + refills * maxTokens);
    bucket.lastRefill = now;
  }
}

/**
 * A bucket whose next touch would refill it to full is indistinguishable from the fresh one
 * its caller would get instead, so dropping it forgives nothing. This — not a guessed idle
 * time — is the eviction rule, and it reclaims memory one window after a caller goes quiet.
 */
function isReclaimable(bucket: TokenBucket, now: number): boolean {
  return now - bucket.lastRefill >= REFILL_INTERVAL;
}

/**
 * One limiter: the bucket map, its cap and the identity rule. The module's own instance is
 * built from config below; the factory exists so the cap and the prefix can be exercised at
 * sizes a gate can reach.
 *
 * The map is CAPPED (RCD-25). When it is full, a caller without a bucket does not get one:
 * every such caller shares ONE overflow bucket until the sweep frees room. That keeps both
 * bounds an attacker could otherwise break — memory (the map never exceeds the cap) and
 * quota (a flood of new identities earns one quota between them, not one each). Callers
 * already in the map keep their own state; evicting them instead (LRU) would let a flood
 * reset an exhausted bucket to full, and refusing outright would lock every newcomer out.
 */
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const buckets = new Map<string, TokenBucket>();
  const overflow: TokenBucket = { tokens: options.maxTokens, lastRefill: Date.now() };

  function bucketFor(req: Request): TokenBucket {
    const key = rateLimitKey(clientIp(req), options.ipv6Prefix);
    const now = Date.now();
    let bucket = buckets.get(key);

    if (!bucket) {
      if (buckets.size >= options.maxBuckets) {
        refillBucket(overflow, options.maxTokens, now);
        return overflow;
      }
      bucket = { tokens: options.maxTokens, lastRefill: now };
      buckets.set(key, bucket);
    }

    refillBucket(bucket, options.maxTokens, now);
    return bucket;
  }

  return {
    /** Spend one token for this request, or reject it. */
    check(req) {
      const bucket = bucketFor(req);

      if (bucket.tokens <= 0) {
        throw new RateLimitError('Rate limit exceeded. Try again later.');
      }

      bucket.tokens--;
    },

    /**
     * Spend `count` EXTRA tokens for work this request fans out into.
     *
     * A batch is one HTTP request that runs up to MAX_BATCH_QUERIES queries, so
     * charging it a single token let a client multiply their effective query budget
     * by 20 simply by wrapping the same reads in /batch. The sub-queries are charged
     * here, together, before any of them run: the batch either affords its whole fan-out
     * or is rejected as a unit (partially-charged work would be the worst of both).
     */
    charge(req, count) {
      if (count <= 0) return;

      const bucket = bucketFor(req);

      if (bucket.tokens < count) {
        throw new RateLimitError(
          `Rate limit exceeded: this batch needs ${count} more request(s) than your remaining quota. Try again later or send fewer queries.`,
        );
      }

      bucket.tokens -= count;
    },

    /** Drop every bucket that would come back full anyway (isReclaimable). */
    sweep() {
      const now = Date.now();
      for (const [key, bucket] of buckets.entries()) {
        if (isReclaimable(bucket, now)) buckets.delete(key);
      }
    },

    size() {
      return buckets.size;
    },
  };
}

const limiter = createRateLimiter({
  maxTokens: config.RATE_LIMIT_RPM,
  maxBuckets: config.RATE_LIMIT_MAX_BUCKETS,
  ipv6Prefix: config.RATE_LIMIT_IPV6_PREFIX,
});

/** Spend one token for this request, or reject it. */
export function checkRateLimit(req: Request): void {
  limiter.check(req);
}

/** Spend `count` extra tokens for a request's fan-out (see RateLimiter.charge). */
export function chargeRateLimit(req: Request, count: number): void {
  limiter.charge(req, count);
}

let cleanupInterval: ReturnType<typeof setInterval> | null = null;

/**
 * Drop buckets that would refill to full on their next touch. Without this the Map grows one
 * entry per distinct client ever seen; the cap bounds it, the sweep keeps the cap for the
 * clients that are actually active.
 */
export function cleanupStaleBuckets(): void {
  limiter.sweep();
}

/** Idempotent: a second call is a no-op rather than a second, orphaned timer. */
export function startRateLimitCleanup(): void {
  if (cleanupInterval) return;
  cleanupInterval = setInterval(cleanupStaleBuckets, 60000);
  // Unref'd so this timer alone never holds the process open — the sweep is housekeeping,
  // not a reason to keep a shutting-down server alive.
  cleanupInterval.unref?.();
}

export function stopRateLimitCleanup(): void {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
  }
}
