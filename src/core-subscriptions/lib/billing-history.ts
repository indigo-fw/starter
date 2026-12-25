import { saasSubscriptionCheckouts as checkouts } from '../schema/subscriptions';
import {
  BillingCheckoutKind as Kind,
  CheckoutPaymentStatus as Payment,
  SubscriptionCheckoutStatus as Status,
} from '../types/checkout';
import {
  readCorrelatedCheckoutPurchase,
  readCorrelatedPackRefund,
} from './checkout-purchase-evidence';
import { type HistoryContext, readFinancialHistory } from './wallet-history';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

export const billingPage = z
  .object({ account: z.string().uuid(), before: z.string().uuid().optional() })
  .strict();

function label(status: string, payment: string) {
  if (status === Status.FULFILLED && payment === Payment.ACCEPTED)
    return 'completed';
  if (status === Status.FULFILLED && payment === Payment.UNKNOWN)
    return 'activated';
  if (status === Status.FAILED && payment === Payment.FAILED) return 'failed';
  if (status === Status.REFUNDED && payment === Payment.REFUNDED)
    return 'refunded';
  if (status === Status.REVIEW || payment !== Payment.UNKNOWN) return 'review';
  return 'pending';
}

/** Original buyer only. Native checkout observations cannot certify external settlements or invoices. */
export async function billingHistory(
  ctx: HistoryContext,
  raw: z.infer<typeof billingPage>
) {
  const input = billingPage.parse(raw);
  return readFinancialHistory(
    ctx,
    input.account,
    async (tx, organizationId, userId) => {
      const owned = and(
        eq(checkouts.organizationId, organizationId),
        eq(checkouts.userId, userId)
      );
      const stamp = sql<string>`to_char(${checkouts.createdAt},'YYYY-MM-DD HH24:MI:SS.US')`;
      const [anchor] = input.before
        ? await tx
            .select({ stamp })
            .from(checkouts)
            .where(and(owned, eq(checkouts.id, input.before)))
            .limit(1)
        : [];
      if (input.before && !anchor) throw new TRPCError({ code: 'FORBIDDEN' });
      const rows = await tx
        .select({
          id: checkouts.id,
          createdAt: checkouts.createdAt,
          kind: checkouts.kind,
          status: checkouts.status,
          paymentStatus: checkouts.paymentStatus,
          interval: checkouts.interval,
        })
        .from(checkouts)
        .where(
          and(
            owned,
            anchor
              ? sql`(${checkouts.createdAt},${checkouts.id}) < (${anchor.stamp}::timestamp,${input.before}::uuid)`
              : undefined
          )
        )
        .orderBy(desc(checkouts.createdAt), desc(checkouts.id))
        .limit(7);
      const items = [];
      for (const row of rows.slice(0, 6)) {
        const kind = row.kind;
        if (kind !== Kind.SUBSCRIPTION && kind !== Kind.TOKEN_PACK)
          throw new TRPCError({ code: 'PRECONDITION_FAILED' });
        const scope = {
          organizationId,
          userId,
          checkoutId: row.id,
          checkoutKind: kind,
        };
        const status = label(row.status, row.paymentStatus);
        const proof =
          status === 'completed'
            ? await readCorrelatedCheckoutPurchase(tx, scope)
            : status === 'refunded'
              ? await readCorrelatedPackRefund(tx, scope)
              : null;
        const interval =
          row.interval === 'monthly' ||
          row.interval === 'quarterly' ||
          row.interval === 'yearly'
            ? row.interval
            : null;
        items.push({
          id: row.id,
          createdAt: row.createdAt,
          kind,
          status,
          interval,
          receipt: proof
            ? {
                amountCents: proof.receipt.amountCents,
                currency: proof.receipt.currency,
                paidAt: proof.receipt.paidAt,
              }
            : null,
        });
      }
      return {
        items,
        next: rows.length > 6 ? (items.at(-1)?.id ?? null) : null,
      };
    }
  );
}
