import { isSessionInvalidated } from './session-invalidation';
import { and, eq, sql } from 'drizzle-orm';

import type { DbClient } from '@/server/db';
import { session } from '@/server/db/schema/auth';

// Server-derived identity only. Call within the transaction that consumes this proof.
export type BrowserIdentity = {
  userId: string;
  sessionId: string;
  activeOrganizationId: string | null;
};

export async function verifyCurrentBrowser(
  tx: DbClient,
  { userId, sessionId, activeOrganizationId }: BrowserIdentity,
  deny: () => never
) {
  const [current] = await tx
    .select({
      createdAt: session.createdAt,
      active: session.activeOrganizationId,
    })
    .from(session)
    .where(
      and(
        eq(session.id, sessionId),
        eq(session.userId, userId),
        sql`${session.expiresAt}>clock_timestamp() AT TIME ZONE 'UTC'`
      )
    )
    .limit(1)
    .for('share');
  if (
    !current ||
    current.active !== activeOrganizationId ||
    isSessionInvalidated(userId, current.createdAt)
  )
    deny();
}
