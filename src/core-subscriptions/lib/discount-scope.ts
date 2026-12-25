import { z } from 'zod';

import { DiscountType } from '@/core-payments/types/payment';
import type { DiscountDefinition } from '@/core-payments/types/payment';

export type DiscountBillingInterval = 'monthly' | 'quarterly' | 'yearly';

export const scopedDiscount = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal(DiscountType.PERCENTAGE),
    value: z.number().min(0).max(100),
  }),
  z.strictObject({
    type: z.literal(DiscountType.FIXED_PRICE),
    value: z.number().int().min(0).max(100_000_00),
  }),
  z.strictObject({
    type: z.literal(DiscountType.TRIAL),
    trialDays: z.number().int().min(1).max(365),
    trialPriceCents: z.number().int().min(0).max(100_000_00),
    trialTokens: z.number().int().min(0).max(100_000).optional(),
    renewalPriceCents: z.number().int().positive().max(100_000_00).optional(),
  }),
  z.strictObject({
    type: z.literal(DiscountType.FREE_TRIAL),
    trialDays: z.number().int().min(1).max(365),
    trialTokens: z.number().int().min(0).max(100_000).optional(),
  }),
]);
export const planWideDiscounts = z
  .record(z.string().min(1).max(50), scopedDiscount)
  .refine((rules) => Object.keys(rules).length <= 100);

export function defaultDiscount(row: {
  discountType: string;
  discountValue: number | null;
  trialDays: number | null;
  trialPriceCents: number | null;
}) {
  const type = row.discountType;
  return scopedDiscount.safeParse(
    type === DiscountType.TRIAL
      ? { type, trialDays: row.trialDays, trialPriceCents: row.trialPriceCents }
      : type === DiscountType.FREE_TRIAL
        ? { type, trialDays: row.trialDays }
        : { type, value: row.discountValue }
  ).data;
}

const planIntervals = z
  .strictObject({
    monthly: scopedDiscount.optional(),
    quarterly: scopedDiscount.optional(),
    yearly: scopedDiscount.optional(),
  })
  .refine((value) => Object.keys(value).length > 0);

export const intervalDiscountScope = z.strictObject({
  kind: z.literal('plan-intervals-v1'),
  plans: z
    .record(z.string().min(1).max(50), planIntervals)
    .refine(
      (value) =>
        Object.keys(value).length > 0 && Object.keys(value).length <= 100
    ),
});

export function hasIntervalDiscountScope(value: unknown): boolean {
  if (
    !value ||
    typeof value !== 'object' ||
    !('kind' in value) ||
    !Object.hasOwn(value, 'kind')
  )
    return false;
  // Older data can have a plan literally named "kind". Its value is a discount definition.
  return (
    !value.kind || typeof value.kind !== 'object' || !('type' in value.kind)
  );
}

export function scopedDiscountForInterval(
  value: unknown,
  planId: string,
  interval: DiscountBillingInterval | undefined
): DiscountDefinition | undefined {
  if (!interval) return;
  const scope = intervalDiscountScope.safeParse(value);
  if (!scope.success || !Object.hasOwn(scope.data.plans, planId)) return;
  const plan = scope.data.plans[planId];
  return plan && Object.hasOwn(plan, interval) ? plan[interval] : undefined;
}
