import { TRPCError } from '@trpc/server';
import { and, eq, isNull, or, sql } from 'drizzle-orm';

import { isSessionInvalidated } from '@/core/lib/auth/session-invalidation';
import type { DrizzleDBOrTx } from '@/server/db';
import { session, user } from '@/server/db/schema/auth';
import { member } from '@/server/db/schema/organization';

export function denied(): never {
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'Checkout unavailable. Refresh billing to check its status.',
  });
}

export async function verifyCheckoutSession(
  tx: DrizzleDBOrTx,
  org: string,
  userId: string,
  sid: string
) {
  const [active, duplicate] = await tx
    .select({ role: member.role, issued: session.createdAt })
    .from(member)
    .innerJoin(user, eq(member.userId, user.id))
    .innerJoin(session, eq(session.userId, user.id))
    .where(
      and(
        eq(member.organizationId, org),
        eq(user.id, userId),
        eq(user.banned, false),
        eq(session.id, sid),
        or(
          isNull(session.activeOrganizationId),
          eq(session.activeOrganizationId, org)
        ),
        sql`${session.expiresAt}>clock_timestamp() AT TIME ZONE 'UTC'`
      )
    )
    .limit(2)
    .for('share');
  if (
    !active ||
    duplicate ||
    !['owner', 'admin'].includes(active.role) ||
    isSessionInvalidated(userId, active.issued)
  )
    denied();
}
