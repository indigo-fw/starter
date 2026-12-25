import {
  type DiscountBillingInterval,
  defaultDiscount,
  hasIntervalDiscountScope,
  intervalDiscountScope,
  planWideDiscounts,
  scopedDiscount,
} from './discount-scope';
import { TRPCError } from '@trpc/server';
import { and, count, eq, getTableColumns, isNull, ne, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { z } from 'zod';

import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import {
  saasSubscriptionCheckouts as checkouts,
  saasDiscountCodes as codes,
  saasDiscountUsages as usages,
} from '@/core-subscriptions/schema/subscriptions';
import { CheckoutPaymentStatus } from '@/core-subscriptions/types/checkout';
import { paymentCurrency } from '@/core/lib/payment-currency';
import type { DbClient, DrizzleDBOrTx } from '@/server/db';

type Term = z.infer<typeof scopedDiscount>;
export type DiscountSummary = Array<{
  plan: string | null;
  interval: DiscountBillingInterval | null;
  currency: string | null;
  rule: Term;
}>;
export function summarizeDiscount(
  row: typeof codes.$inferSelect
): DiscountSummary {
  const result: DiscountSummary = [];
  const append = (
    plan: string | null,
    interval: DiscountBillingInterval | null,
    rule: Term
  ) => {
    let currency: string | null = null;
    if (plan) {
      const selected = getSubscriptionsDeps().getPlan(plan);
      if (selected?.id === plan) {
        try {
          currency = paymentCurrency(selected.currency);
        } catch {
          currency = null;
        }
      }
    }
    result.push({ plan, interval, currency, rule });
  };
  const raw = row.planSpecificDiscounts;
  if (hasIntervalDiscountScope(raw)) {
    const scope = intervalDiscountScope.safeParse(raw);
    if (!scope.success) return [];
    for (const [id, terms] of Object.entries(scope.data.plans)) {
      for (const period of ['monthly', 'quarterly', 'yearly'] as const) {
        const rule = terms[period];
        if (rule) append(id, period, rule);
      }
    }
    return result;
  }
  if (raw !== null) {
    const rules = planWideDiscounts.safeParse(raw);
    if (!rules.success) return [];
    for (const [id, rule] of Object.entries(rules.data)) append(id, null, rule);
  }
  const fallback = defaultDiscount(row);
  if (!fallback) return [];
  append(null, null, fallback);
  return result;
}

type CodeKey = { id?: string; code: string };

export function requireEditableDiscount(offer: CodeKey) {
  if (getSubscriptionsDeps().managedDiscount?.(offer))
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'This discount is managed separately',
    });
}

// Compare the staff view to the row under lock, even if an external editor preserved updatedAt.
export function withDiscountRevision(row: typeof codes.$inferSelect) {
  const revision = createHash('sha256')
    .update(
      JSON.stringify([
        row.id,
        row.code,
        row.isActive,
        row.discountType,
        row.discountValue,
        row.trialDays,
        row.trialPriceCents,
        row.planSpecificDiscounts,
        row.maxUses,
        row.currentUses,
        row.maxUsesPerUser,
        row.validFrom,
        row.validUntil,
        row.timeLimitHours,
        row.createdAt,
        row.updatedAt,
      ])
    )
    .digest('hex');
  return { ...row, revision };
}

export async function listDiscounts(client: DbClient) {
  const rows = await client
    .select({
      ...getTableColumns(codes),
      // Single-table Drizzle projections strip column qualifiers. Explicitly
      // name the outer table or PostgreSQL resolves id to the inner usage.
      hasHistory: sql<boolean>`EXISTS(SELECT 1 FROM ${usages} WHERE ${usages.discountCodeId}=${codes}.${sql.identifier(codes.id.name)})`,
    })
    .from(codes)
    .orderBy(sql`${codes.createdAt} DESC`, codes.id)
    .limit(100);
  const managed = getSubscriptionsDeps().managedDiscount;
  return rows.map(({ hasHistory, ...row }) => {
    const protectedCode = managed?.({ id: row.id, code: row.code }) ?? false;
    return {
      ...withDiscountRevision(row),
      terms: summarizeDiscount(row),
      managed: protectedCode,
      canDelete: !protectedCode && row.currentUses === 0 && !hasHistory,
    };
  });
}

export async function lockEditableDiscount(
  tx: DrizzleDBOrTx,
  id: string,
  maxUses?: number | null,
  expectedRevision?: string
) {
  const [row] = await tx
    .select()
    .from(codes)
    .where(eq(codes.id, id))
    .limit(1)
    .for('update');
  if (!row)
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Discount code not found',
    });
  requireEditableDiscount(row);
  if (
    expectedRevision !== undefined &&
    withDiscountRevision(row).revision !== expectedRevision
  )
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'This discount changed. Reload the current terms and try again.',
    });
  if (maxUses !== undefined && maxUses !== null) {
    // Checkout reserves capacity under the same code lock. A verified failure
    // releases a slot. An unanswered or disputed checkout still holds it.
    const [pending] = await tx
      .select({ total: count() })
      .from(usages)
      .innerJoin(checkouts, eq(checkouts.discountUsageId, usages.id))
      .where(
        and(
          eq(usages.discountCodeId, id),
          isNull(usages.usedAt),
          ne(checkouts.paymentStatus, CheckoutPaymentStatus.FAILED)
        )
      )
      .limit(1);
    if (!pending || maxUses < row.currentUses + pending.total)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'The usage limit must cover completed and reserved checkouts.',
      });
  }
  return row;
}

export async function deleteUnusedDiscount(
  tx: DrizzleDBOrTx,
  id: string,
  expectedRevision?: string
) {
  const row = await lockEditableDiscount(tx, id, undefined, expectedRevision);
  // Keep the reservation and payment trail even if a use was removed or expired.
  const [history] = await tx
    .select({ id: usages.id })
    .from(usages)
    .where(eq(usages.discountCodeId, id))
    .limit(1);
  if (history || row.currentUses !== 0)
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Discount usage must be retained. Deactivate the code instead.',
    });
  await tx.delete(codes).where(eq(codes.id, id));
}
