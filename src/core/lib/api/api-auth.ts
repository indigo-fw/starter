import crypto from 'crypto';
import { eq } from 'drizzle-orm';

import { getClientIp } from '@/core/lib/api/client-ip';
import { checkRateLimit as redisRateLimit } from '@/core/lib/infra/rate-limit';
import { getRequestRedis } from '@/core/lib/infra/redis';
import { db } from '@/server/db';
import { cmsOptions } from '@/server/db/schema';

/** Validate API key from x-api-key header. Returns true if valid or if no key is configured. */
export async function validateApiKey(request: Request): Promise<boolean> {
  const [option] = await db
    .select({ value: cmsOptions.value })
    .from(cmsOptions)
    .where(eq(cmsOptions.key, 'api.key'))
    .limit(1);

  if (option?.value == null || option.value === '') return true; // No key configured = public access

  const providedKey = request.headers.get('x-api-key');
  if (!providedKey) return false;

  if (typeof option.value !== 'string') return false;
  const hash = crypto.createHash('sha256').update(providedKey).digest('hex');
  const a = Buffer.from(hash);
  const b = Buffer.from(option.value);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Redis-backed rate limiter: 100 req/min per IP. Falls back to allowing if Redis unavailable. */
export async function checkRateLimit(request: Request): Promise<boolean> {
  const ip = getClientIp(request.headers);
  const redis = getRequestRedis();
  const result = await redisRateLimit(redis, `api:ip:${ip}`, {
    windowMs: 60_000,
    maxRequests: 100,
  });
  return result.allowed;
}

/** Key requirements can change for the same URL. Keep shared caches out of
 * authentication, preview reads, rate limits and error responses. */
export function apiHeaders(): HeadersInit {
  return {
    'Content-Type': 'application/json',
    'Cache-Control': 'private, no-store',
    'X-Robots-Tag': 'noindex',
    'Referrer-Policy': 'no-referrer',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'x-api-key, content-type',
  };
}
