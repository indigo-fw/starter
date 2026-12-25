import { TRPCError } from '@trpc/server';
import { and, asc, eq } from 'drizzle-orm';

import { db } from '@/server/db';
import { member } from '@/server/db/schema/organization';

/** A selected organization is a preference. Verify membership on every resolution. */
export async function resolveOrgId(
  activeOrganizationId: string | null | undefined,
  userId: string
): Promise<string> {
  // A stale selection must never silently redirect a command to another wallet.
  const selected = activeOrganizationId != null;
  const [firstMembership] = await db
    .select({ organizationId: member.organizationId })
    .from(member)
    .where(
      and(
        eq(member.userId, userId),
        selected ? eq(member.organizationId, activeOrganizationId) : undefined
      )
    )
    .orderBy(asc(member.createdAt), asc(member.id))
    .limit(1);

  if (!firstMembership) {
    if (selected)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Organization unavailable.',
      });
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'No organization found. Please create or join an organization.',
    });
  }

  return firstMembership.organizationId;
}
