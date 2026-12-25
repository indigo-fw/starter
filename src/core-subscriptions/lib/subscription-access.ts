import { and, desc, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';

import { saasSubscriptions } from '@/core-subscriptions/schema/subscriptions';
import { type DrizzleDBOrTx, db } from '@/server/db';

function periodStart() {
  return sql<Date>`coalesce(${saasSubscriptions.currentPeriodStart}, ${saasSubscriptions.createdAt})`;
}

/** Explicit deadlines prevent stale provider states from granting indefinite access. */
function entitlementCondition(now: Date) {
  const instant = sql`${now.toISOString()}::timestamp`;
  const start = periodStart();
  const paidTerm = gt(saasSubscriptions.currentPeriodEnd, instant);
  const grace = gt(saasSubscriptions.gracePeriodEndsAt, instant);
  return and(
    lte(start, instant),
    or(
      isNull(saasSubscriptions.currentPeriodEnd),
      gt(saasSubscriptions.currentPeriodEnd, start)
    ),
    or(
      and(
        inArray(saasSubscriptions.status, ['active', 'past_due']),
        or(paidTerm, grace)
      ),
      and(
        eq(saasSubscriptions.status, 'trialing'),
        gt(
          sql<Date>`least(${saasSubscriptions.trialEnd}, ${saasSubscriptions.currentPeriodEnd})`,
          instant
        )
      ),
      and(
        eq(saasSubscriptions.status, 'canceled'),
        eq(saasSubscriptions.cancelAtPeriodEnd, true),
        paidTerm
      )
    )
  );
}

function latestOrder() {
  // UUID breaks exact ties only; it is not a chronological identifier.
  return [
    desc(periodStart()),
    desc(saasSubscriptions.updatedAt),
    desc(saasSubscriptions.createdAt),
    desc(saasSubscriptions.id),
  ];
}

/** Authorization lookup: no history fallback, including when a cron is delayed. */
export async function getEntitlementSubscription(
  orgId: string,
  now: Date = new Date(),
  options?: { tx?: DrizzleDBOrTx; lock?: boolean }
) {
  const query = (options?.tx ?? db)
    .select()
    .from(saasSubscriptions)
    .where(
      and(
        eq(saasSubscriptions.organizationId, orgId),
        entitlementCondition(now)
      )
    )
    .orderBy(...latestOrder())
    .limit(1);
  const [sub] = options?.lock ? await query.for('share') : await query;
  return sub ?? null;
}

export function billingSubscriptionOrder(now: Date) {
  return [
    sql`case when ${entitlementCondition(now)} then 0 else 1 end`,
    ...latestOrder(),
  ];
}

/** Billing display/customer reuse may need history, which must not grant access. */
export async function getBillingSubscription(
  orgId: string,
  providerId?: string,
  now: Date = new Date(),
  options?: { tx: DrizzleDBOrTx }
) {
  const query = (options?.tx ?? db)
    .select()
    .from(saasSubscriptions)
    .where(
      and(
        eq(saasSubscriptions.organizationId, orgId),
        providerId === undefined
          ? undefined
          : eq(saasSubscriptions.providerId, providerId)
      )
    )
    .orderBy(...billingSubscriptionOrder(now))
    .limit(1);
  const [sub] = options ? await query.for('share') : await query;
  return sub ?? null;
}
