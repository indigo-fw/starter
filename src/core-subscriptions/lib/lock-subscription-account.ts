import { TRPCError } from '@trpc/server';
import { and, eq, isNotNull, notExists } from 'drizzle-orm';

import type { DrizzleDBOrTx } from '@/server/db';
import { member, organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

/** Serialize grants with personal account cleanup. Read the fence after acquiring
 * the parent lock, so a callback queued behind cleanup sees its committed hold.
 * Accounts with an unfenced member and accounts before their first membership keep their
 * existing billing behavior. This is not permission to initiate a charge.
 */
export async function lockSubscriptionAccount(
  tx: DrizzleDBOrTx,
  orgId: string
) {
  if ('$client' in tx)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Billing account transaction required',
    });
  const [account] = await tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, orgId))
    .limit(1)
    .for('no key update');
  if (!account)
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Subscription account not found',
    });
  const [blocked] = await tx
    .select({ id: member.userId })
    .from(member)
    .innerJoin(userWriteFences, eq(member.userId, userWriteFences.userId))
    .where(
      and(
        eq(member.organizationId, orgId),
        isNotNull(userWriteFences.blockedAt)
      )
    )
    .limit(1)
    .for('share', { of: member });
  if (!blocked) return;
  const [other] = await tx
    .select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.organizationId, orgId),
        notExists(
          tx
            .select({ id: userWriteFences.userId })
            .from(userWriteFences)
            .where(
              and(
                eq(userWriteFences.userId, member.userId),
                isNotNull(userWriteFences.blockedAt)
              )
            )
        )
      )
    )
    .limit(1)
    .for('share');
  if (!other)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Billing account is blocked',
    });
}
