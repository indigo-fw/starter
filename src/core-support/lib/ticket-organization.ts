import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';

import type { DbClient } from '@/server/db';

// Match resolveOrgId's first membership ordering, using the request's database.
// Lock that membership on writes so a concurrent revocation cannot split a command.
export function selectedMembership(
  actor: string,
  selected?: string | null,
  lock = false
) {
  return sql`(SELECT m.organization_id FROM public.member m WHERE m.user_id=${actor}
 ${selected == null ? sql`` : sql`AND m.organization_id=${selected}`}
 ORDER BY m.created_at,m.id LIMIT 1 ${lock ? sql`FOR SHARE` : sql``})`;
}
export async function lockMembership(
  db: DbClient,
  actor: string,
  org: string,
  selected?: string | null
) {
  const [row] = await db.execute<{ current: boolean }>(
    sql`SELECT ${selectedMembership(actor, selected, true)}=${org} AS current`
  );
  if (row?.current !== true) throw new TRPCError({ code: 'FORBIDDEN' });
}
