import {
  type DiscountBillingInterval,
  intervalDiscountScope,
} from './discount-scope';
import { getPlanIntervalPrice } from './plan-interval';
import { TRPCError } from '@trpc/server';
import { createHash } from 'node:crypto';

import { DiscountType } from '@/core-payments/types/payment';
import type { PlanDefinition } from '@/core-subscriptions/types/billing';
import { paymentCurrency } from '@/core/lib/payment-currency';

type Candidate = Pick<
  PlanDefinition,
  'id' | 'currency' | 'priceMonthly' | 'priceQuarterly' | 'priceYearly'
>;
export type DiscountOption = {
  plan: string;
  interval: DiscountBillingInterval;
  currency: string;
  priceCents: number;
};
export function discountCatalogue(plans: readonly Candidate[]) {
  const options: DiscountOption[] = [];
  const seen = new Set<string>();
  for (const plan of plans) {
    if (seen.has(plan.id))
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Duplicate billing plan.',
      });
    seen.add(plan.id);
    if (!plan.id || plan.id.length > 50 || plan.id === '__proto__') continue;
    for (const interval of ['monthly', 'quarterly', 'yearly'] as const) {
      const priceCents = getPlanIntervalPrice(plan, interval);
      if (priceCents === undefined || priceCents < 2) continue;
      options.push({
        plan: plan.id,
        interval,
        currency: paymentCurrency(plan.currency),
        priceCents,
      });
    }
  }
  if (options.length > 300)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Too many plan prices to edit together.',
    });
  return {
    options,
    revision: createHash('sha256')
      .update(JSON.stringify(options))
      .digest('hex'),
  };
}

export function requireCurrentCatalogue(
  catalogue: ReturnType<typeof discountCatalogue>,
  expected: string | undefined,
  scope: unknown
) {
  if (expected !== catalogue.revision)
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'The price catalogue changed. Open the offer again.',
    });
  const parsed = intervalDiscountScope.safeParse(scope);
  const reject = (): never => {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        'Use configured periods and a first price below the regular price.',
    });
  };
  if (!parsed.success) return reject();
  for (const [plan, periods] of Object.entries(parsed.data.plans)) {
    for (const [interval, rule] of Object.entries(periods)) {
      const current = catalogue.options.find(
        (entry) => entry.plan === plan && entry.interval === interval
      );
      if (!current || !rule) return reject();
      if (
        rule.type === DiscountType.FIXED_PRICE &&
        (rule.value <= 0 || rule.value >= current.priceCents)
      )
        return reject();
      if (
        rule.type === DiscountType.TRIAL &&
        rule.trialPriceCents > current.priceCents
      )
        return reject();
    }
  }
}
