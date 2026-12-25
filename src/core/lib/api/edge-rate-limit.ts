/**
 * Edge rate limiting — bounded local counters plus an optional shared Redis window.
 *
 * Used by the Next.js proxy to rate-limit auth/API endpoints before tRPC.
 * Charge each request once locally, even while Redis is healthy. A connection
 * error or partial pipeline must not open a fresh allowance on this instance.
 */
import { registerMemoryStat } from '@/core/lib/infra/memory-stats';

// ─── In-memory fallback (single-instance only) ──────────────────────────────

/**
 * Hard cap on tracked IP/policy buckets. The 5-minute sweep alone is not a bound: a
 * client rotating spoofed addresses can insert far faster than the sweep
 * drains, and each entry lives for a full window. Beyond the cap the oldest
 * entry is evicted — the limiter degrades to "forgets early" under flood,
 * never to unbounded growth.
 */
const MAX_TRACKED_IPS = 10_000;

// The same IP may have an auth policy and an API policy; neither spends the other's allowance.
function policyKey(ip: string, windowMs: number, maxRequests: number): string {
  return `${windowMs}:${maxRequests}:${ip}`;
}
const ipHits = new Map<string, { count: number; resetAt: number }>();
let lastCleanup = Date.now();

registerMemoryStat('edgeRateLimitIps', () => ipHits.size);

function sweepExpired(now: number): void {
  for (const [key, val] of ipHits) {
    if (val.resetAt < now) ipHits.delete(key);
  }
}

/** Make room for one more entry: drop expired ones first, then the oldest. */
function evictForInsert(now: number): void {
  if (ipHits.size < MAX_TRACKED_IPS) return;
  sweepExpired(now);
  // Map iterates in insertion order, so the first key is the oldest entry.
  while (ipHits.size >= MAX_TRACKED_IPS) {
    const oldest = ipHits.keys().next();
    if (oldest.done) break;
    ipHits.delete(oldest.value);
  }
}

export function memoryRateLimit(
  ip: string,
  windowMs: number,
  maxRequests: number,
  now = Date.now()
): boolean {
  // Periodic cleanup (every 5 minutes)
  if (now - lastCleanup > 300_000) {
    lastCleanup = now;
    sweepExpired(now);
  }

  const key = policyKey(ip, windowMs, maxRequests);
  const entry = ipHits.get(key);
  if (!entry || entry.resetAt < now) {
    if (!entry) evictForInsert(now);
    ipHits.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  entry.count++;
  return entry.count <= maxRequests;
}

/** Number of IP/policy buckets currently tracked by the in-memory fallback (for testing). */
export function memoryRateLimitSize(): number {
  return ipHits.size;
}

/** Clear all tracked IPs (for testing) */
export function resetMemoryRateLimit(): void {
  ipHits.clear();
  lastCleanup = Date.now();
}

// ─── Redis-backed rate limit (multi-instance safe) ──────────────────────────

// Retry transient initialization failures without probing Redis on every request.
const REDIS_RETRY_MS = 5000;
let redisRetryAt = 0;

export async function edgeRateLimit(
  ip: string,
  windowMs: number,
  maxRequests: number
): Promise<boolean> {
  const local = memoryRateLimit(ip, windowMs, maxRequests);
  if (!local || Date.now() < redisRetryAt) return local;

  try {
    const { getRequestRedis } = await import('@/core/lib/infra/redis');
    const { checkRateLimit } = await import('@/core/lib/infra/rate-limit');
    const redis = getRequestRedis();
    if (!redis) {
      redisRetryAt = Date.now() + REDIS_RETRY_MS;
      return local;
    }
    redisRetryAt = 0;
    const result = await checkRateLimit(
      redis,
      `rl:proxy:${policyKey(ip, windowMs, maxRequests)}`,
      {
        windowMs,
        maxRequests,
      }
    );
    if (!result.allowed) {
      // Preserve a denial learned from other instances through a disconnect.
      const current = ipHits.get(policyKey(ip, windowMs, maxRequests));
      if (current) {
        current.count = maxRequests;
        current.resetAt = Math.max(
          current.resetAt,
          Date.now() + Math.min(windowMs, result.retryAfterMs)
        );
      }
    }
    return result.allowed;
  } catch {
    redisRetryAt = Date.now() + REDIS_RETRY_MS;
    return local;
  }
}

/** Reset Redis availability flag (for testing) */
export function resetRedisAvailability(): void {
  redisRetryAt = 0;
}
