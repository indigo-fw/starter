import { eq } from 'drizzle-orm';

import { detectGeo } from '@/core/lib/analytics/geo';
import { extractRequestContext } from '@/core/lib/api/request-context';
import { createLogger } from '@/core/lib/infra/logger';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';

const log = createLogger('geo-sync');

/**
 * Keep the region of an account current: looked up when its address changed or
 * the region is still unknown, otherwise only read. Never call it for a staff
 * member who acts as the user, it would store the region of the staff member.
 */
export async function syncUserGeo(
  userId: string,
  headers: Headers
): Promise<{ synced: boolean; country: string | null; state: string | null }> {
  const { ip } = extractRequestContext(headers);
  const [existing] = await db
    .select({
      lastIp: user.lastIp,
      country: user.country,
      state: user.state,
      preferredCurrency: user.preferredCurrency,
    })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  const region = {
    country: existing?.country ?? null,
    state: existing?.state ?? null,
  };
  // Skip if no real IP
  if (!existing || ip === '0.0.0.0') return { synced: false, ...region };

  const ipChanged = existing.lastIp !== ip;
  // Rules differ between US states. A missing time zone alone is no reason to ask on every page.
  const missingGeo =
    !existing.country || (existing.country === 'US' && !existing.state);
  if (!ipChanged && !missingGeo) return { synced: false, ...region };

  try {
    const geo = await detectGeo(headers, ip);
    if (!ipChanged && !geo.country) return { synced: false, ...region };
    const moved = !!geo.country && geo.country !== existing.country;
    if (geo.country) {
      region.country = geo.country;
      // A state belongs to its country and never outlives it.
      region.state = geo.state ?? (moved ? null : existing.state);
    }
    if (
      !ipChanged &&
      region.country === existing.country &&
      region.state === existing.state
    )
      return { synced: false, ...region };
    await db
      .update(user)
      .set({
        lastIp: ip,
        updatedAt: new Date(),
        ...region,
        ...(geo.timezone ? { timezone: geo.timezone } : {}),
        ...(geo.currency && (ipChanged || !existing.preferredCurrency)
          ? { preferredCurrency: geo.currency }
          : {}),
      })
      .where(eq(user.id, userId));
    log.info('Geo synced', { userId, country: geo.country });
    return { synced: true, ...region };
  } catch (err: unknown) {
    log.warn('Geo sync failed', { userId, error: String(err) });
    return { synced: false, ...region };
  }
}
