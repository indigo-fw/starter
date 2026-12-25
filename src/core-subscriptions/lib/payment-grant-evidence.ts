import type { TokenDbClient } from './token-service';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, exists, lte, sql } from 'drizzle-orm';

import {
  saasSubscriptionPaymentGrants,
  saasSubscriptions,
  saasTokenTransactions,
} from '@/core-subscriptions/schema/subscriptions';

/** Shared check for a joined snapshot or an explicitly read credit. */
export function assertPaymentGrantCredit(
  receipt: typeof saasSubscriptionPaymentGrants.$inferSelect,
  credit:
    | Pick<
        typeof saasTokenTransactions.$inferSelect,
        'id' | 'organizationId' | 'amount' | 'reason' | 'metadata'
      >
    | null
    | undefined
): void {
  if (receipt.tokenAmount === 0 && receipt.ledgerId === null) return;
  const metadata: unknown = credit?.metadata;
  if (
    receipt.tokenAmount <= 0 ||
    !credit ||
    credit.id !== receipt.ledgerId ||
    credit.organizationId !== receipt.organizationId ||
    credit.amount !== receipt.tokenAmount ||
    credit.reason !== 'subscription_grant' ||
    typeof metadata !== 'object' ||
    metadata === null ||
    !('paymentGrantId' in metadata) ||
    metadata.paymentGrantId !== receipt.id ||
    !('bucket' in metadata) ||
    metadata.bucket !== receipt.tokenBucket
  ) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Payment grant ledger evidence needs reconciliation',
    });
  }
}

/** A receipt without its atomic credit is not valid grant evidence. */
export async function assertPaymentGrantLedger(
  tx: TokenDbClient,
  receipt: typeof saasSubscriptionPaymentGrants.$inferSelect
): Promise<void> {
  if (receipt.tokenAmount === 0 && receipt.ledgerId === null) return;
  const [credit] = await tx
    .select()
    .from(saasTokenTransactions)
    .where(
      and(
        eq(saasTokenTransactions.id, receipt.ledgerId ?? ''),
        eq(saasTokenTransactions.organizationId, receipt.organizationId)
      )
    )
    .limit(1);
  assertPaymentGrantCredit(receipt, credit);
}

/** Proves an explicit paid term, not access eligibility. Caller must lock/authorize the current subscription first. */
export async function findSubscriptionPeriodPaymentGrant(
  tx: TokenDbClient,
  subscription: Pick<
    typeof saasSubscriptions.$inferSelect,
    | 'id'
    | 'organizationId'
    | 'providerId'
    | 'planId'
    | 'interval'
    | 'currentPeriodStart'
    | 'currentPeriodEnd'
  >,
  now = new Date()
) {
  const start = subscription.currentPeriodStart,
    end = subscription.currentPeriodEnd,
    interval = subscription.interval;
  if (
    !start ||
    !end ||
    end <= start ||
    !interval ||
    !['monthly', 'quarterly', 'yearly'].includes(interval)
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Explicit paid subscription boundaries need reconciliation',
    });
  const [receipt] = await tx
    .select()
    .from(saasSubscriptionPaymentGrants)
    .where(
      and(
        eq(saasSubscriptionPaymentGrants.subscriptionId, subscription.id),
        eq(
          saasSubscriptionPaymentGrants.organizationId,
          subscription.organizationId
        ),
        eq(saasSubscriptionPaymentGrants.providerId, subscription.providerId),
        eq(saasSubscriptionPaymentGrants.planId, subscription.planId),
        eq(saasSubscriptionPaymentGrants.interval, interval),
        // Compare native columns before JavaScript Date can discard microseconds.
        exists(
          tx
            .select({ id: saasSubscriptions.id })
            .from(saasSubscriptions)
            .where(
              and(
                eq(saasSubscriptions.id, subscription.id),
                eq(
                  saasSubscriptions.organizationId,
                  subscription.organizationId
                ),
                eq(saasSubscriptions.providerId, subscription.providerId),
                eq(saasSubscriptions.planId, subscription.planId),
                eq(saasSubscriptions.interval, interval),
                sql`date_trunc('milliseconds', ${saasSubscriptions.currentPeriodStart}) = ${start.toISOString()}::timestamp`,
                sql`date_trunc('milliseconds', ${saasSubscriptions.currentPeriodEnd}) = ${end.toISOString()}::timestamp`,
                eq(
                  saasSubscriptionPaymentGrants.periodStart,
                  saasSubscriptions.currentPeriodStart
                ),
                eq(
                  saasSubscriptionPaymentGrants.periodEnd,
                  saasSubscriptions.currentPeriodEnd
                )
              )
            )
            .limit(1)
        ),
        lte(saasSubscriptionPaymentGrants.paidAt, now)
      )
    )
    .orderBy(
      desc(saasSubscriptionPaymentGrants.paidAt),
      desc(saasSubscriptionPaymentGrants.createdAt),
      desc(saasSubscriptionPaymentGrants.id)
    )
    .limit(1)
    .for('share');
  if (!receipt) return null;
  await assertPaymentGrantLedger(tx, receipt);
  return receipt;
}

/** Strict authorization callers must never interpret missing money as an eligible paid term. */
export async function assertSubscriptionPeriodPaymentGrant(
  ...args: Parameters<typeof findSubscriptionPeriodPaymentGrant>
) {
  const receipt = await findSubscriptionPeriodPaymentGrant(...args);
  if (!receipt)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Verified payment for the current subscription term is required',
    });
  return receipt;
}
