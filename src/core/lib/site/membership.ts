import { asc, eq } from 'drizzle-orm';

import { createLogger } from '@/core/lib/infra/logger';
import { registerMemoryStat } from '@/core/lib/infra/memory-stats';
import { type DbClient, db } from '@/server/db';
import { siteMembers } from '@/server/db/schema/site-members';

const logger = createLogger('site-membership');
const MAX_REMEMBERED = 10_000;
// Process-global and bounded: avoids a write on every request once a
// membership is known, without growing with traffic.
const KEY = Symbol.for('indigo.siteMemberships');
const runtime = globalThis as typeof globalThis & { [KEY]?: Set<string> };
const known = (runtime[KEY] ??= new Set<string>());
registerMemoryStat('site.memberships', () => known.size);

/** Records the account's first visit to a site; idempotent and never fatal. */
export async function ensureSiteMembership(
  userId: string,
  siteId: string
): Promise<void> {
  const key = userId + ':' + siteId;
  if (known.has(key)) return;
  try {
    await db
      .insert(siteMembers)
      .values({ userId, siteId })
      .onConflictDoNothing();
  } catch (error) {
    // An erased (fenced) or missing account simply has no membership.
    logger.debug('Site membership not recorded', {
      siteId,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (known.size >= MAX_REMEMBERED) {
    const oldest = known.values().next().value;
    if (oldest !== undefined) known.delete(oldest);
  }
  known.add(key);
}

export function forgetSiteMemberships(userId: string): void {
  for (const key of known) if (key.startsWith(userId + ':')) known.delete(key);
}

export async function eraseSiteMemberships(
  client: DbClient,
  userId: string
): Promise<void> {
  await client.delete(siteMembers).where(eq(siteMembers.userId, userId));
  forgetSiteMemberships(userId);
}

export async function exportSiteMemberships(client: DbClient, userId: string) {
  return client
    .select({
      siteId: siteMembers.siteId,
      firstSeenAt: siteMembers.firstSeenAt,
    })
    .from(siteMembers)
    .where(eq(siteMembers.userId, userId))
    .orderBy(asc(siteMembers.firstSeenAt))
    .limit(100);
}
