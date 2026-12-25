import { inOpeningTerm, readOpeningTerm } from './opening-terms';
import { assertPaymentGrantLedger } from './payment-grant-evidence';
import { TRPCError } from '@trpc/server';
import { and, desc, eq } from 'drizzle-orm';

import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import { claimSubscriptionGrant } from '@/core-subscriptions/lib/subscription-grant-claim';
import type { GrantableSubscription } from '@/core-subscriptions/lib/token-grants';
import {
  addTokens,
  broadcastTokenBalance,
} from '@/core-subscriptions/lib/token-service';
import {
  saasSubscriptionPaymentGrants,
  saasTokenTransactions,
} from '@/core-subscriptions/schema/subscriptions';
import type { RollingTokenGrant } from '@/core-subscriptions/types/billing';
import { db } from '@/server/db';
import { organization } from '@/server/db/schema/organization';

const DAY_MS = 86_400_000;

/** Inclusive lookback matches a credit still present exactly N days later. */
export function isRollingGrantDue(
  lastCreditAt: Date | null,
  now: Date,
  days: number
): boolean {
  if (
    !Number.isInteger(days) ||
    days < 1 ||
    days > 366 ||
    !Number.isFinite(now.getTime()) ||
    (lastCreditAt !== null && !Number.isFinite(lastCreditAt.getTime()))
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid rolling grant evidence',
    });
  }
  return (
    lastCreditAt === null ||
    lastCreditAt.getTime() < now.getTime() - days * DAY_MS
  );
}

/** Account serialization prevents overlapping subscriptions from granting twice. */
export async function grantRollingSubscriptionTokens(
  sub: GrantableSubscription,
  amount: number,
  policy: RollingTokenGrant
): Promise<boolean> {
  if (
    sub.status !== 'active' ||
    !policy.intervals.some((interval) => interval === sub.interval)
  )
    return false;
  const start = sub.currentPeriodStart ?? sub.createdAt;
  const end = sub.currentPeriodEnd;
  if (!end || start > new Date() || end <= start) return false;
  let balance: number | null = null;
  await db.transaction(async (tx) => {
    const [account] = await tx
      .select({ id: organization.id })
      .from(organization)
      .where(eq(organization.id, sub.organizationId))
      .limit(1)
      .for('no key update');
    if (!account)
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Billing account not found',
      });

    if (policy.requirePaymentReceipt !== false) {
      const [paid] = await tx
        .select()
        .from(saasSubscriptionPaymentGrants)
        .where(
          and(
            eq(saasSubscriptionPaymentGrants.subscriptionId, sub.id),
            eq(
              saasSubscriptionPaymentGrants.organizationId,
              sub.organizationId
            ),
            eq(saasSubscriptionPaymentGrants.planId, sub.planId),
            eq(saasSubscriptionPaymentGrants.periodStart, start),
            eq(saasSubscriptionPaymentGrants.periodEnd, end)
          )
        )
        .limit(1);
      if (paid) await assertPaymentGrantLedger(tx, paid);
      else if (!inOpeningTerm(await readOpeningTerm(tx, sub.id), sub)) return;
    }

    const now = new Date();
    const [credit] = await tx
      .select({ at: saasTokenTransactions.createdAt })
      .from(saasTokenTransactions)
      .where(
        and(
          eq(saasTokenTransactions.organizationId, sub.organizationId),
          eq(saasTokenTransactions.reason, 'subscription_grant')
        )
      )
      .orderBy(
        desc(saasTokenTransactions.createdAt),
        desc(saasTokenTransactions.id)
      )
      .limit(1);
    const imported =
      (await getSubscriptionsDeps().getHistoricalSubscriptionGrantAt?.(
        sub.organizationId,
        tx
      )) ?? null;
    // Validate both inputs before choosing the latest, including future evidence.
    isRollingGrantDue(imported, now, policy.days);
    const latest =
      imported && (!credit || imported > credit.at)
        ? imported
        : (credit?.at ?? null);
    if (!isRollingGrantDue(latest, now, policy.days)) return;
    if (!(await claimSubscriptionGrant(tx, sub, 'R:' + now.getTime()))) return;
    balance = await addTokens(
      sub.organizationId,
      amount,
      'subscription_grant',
      {
        planId: sub.planId,
        subscriptionId: sub.id,
        cadence: 'rolling-days',
        days: policy.days,
      },
      { tx, bucket: policy.bucket }
    );
  });
  if (balance === null) return false;
  broadcastTokenBalance(sub.organizationId, balance);
  return true;
}
