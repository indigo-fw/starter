import type { GrantableSubscription } from './token-grants';
import type { TokenDbClient } from './token-service';
import { and, eq, isNull, or, sql } from 'drizzle-orm';

import { saasSubscriptions } from '@/core-subscriptions/schema/subscriptions';

/** A stale worker cannot replace a newer claim or credit a changed paid term. */
export async function claimSubscriptionGrant(
  tx: TokenDbClient,
  sub: GrantableSubscription,
  claimKey: string
): Promise<boolean> {
  const [claimed] = await tx
    .update(saasSubscriptions)
    .set({ lastGrantPeriodKey: claimKey, updatedAt: new Date() })
    .where(
      and(
        eq(saasSubscriptions.id, sub.id),
        eq(saasSubscriptions.organizationId, sub.organizationId),
        eq(saasSubscriptions.planId, sub.planId),
        eq(saasSubscriptions.status, sub.status),
        sub.interval === null
          ? isNull(saasSubscriptions.interval)
          : eq(saasSubscriptions.interval, sub.interval),
        sub.currentPeriodStart === null
          ? isNull(saasSubscriptions.currentPeriodStart)
          : eq(saasSubscriptions.currentPeriodStart, sub.currentPeriodStart),
        sub.currentPeriodEnd === null
          ? isNull(saasSubscriptions.currentPeriodEnd)
          : eq(saasSubscriptions.currentPeriodEnd, sub.currentPeriodEnd),
        or(
          isNull(saasSubscriptions.currentPeriodEnd),
          sql`${saasSubscriptions.currentPeriodEnd} > (clock_timestamp() AT TIME ZONE 'UTC')`
        ),
        sub.lastGrantPeriodKey === null
          ? isNull(saasSubscriptions.lastGrantPeriodKey)
          : eq(saasSubscriptions.lastGrantPeriodKey, sub.lastGrantPeriodKey)
      )
    )
    .returning({ id: saasSubscriptions.id });

  return Boolean(claimed);
}
