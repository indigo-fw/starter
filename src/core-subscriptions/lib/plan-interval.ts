import type { PlanDefinition } from '../types/billing';

import type { BillingInterval } from '@/core-payments/types/payment';

export function isBillingInterval(value: unknown): value is BillingInterval {
  return value === 'monthly' || value === 'quarterly' || value === 'yearly';
}

/** Never derive an unconfigured quarter from a monthly price. */
export function getPlanIntervalPrice(
  plan: Pick<PlanDefinition, 'priceMonthly' | 'priceQuarterly' | 'priceYearly'>,
  interval: BillingInterval
): number | undefined {
  const price =
    interval === 'yearly'
      ? plan.priceYearly
      : interval === 'quarterly'
        ? plan.priceQuarterly
        : plan.priceMonthly;
  return price !== undefined && Number.isSafeInteger(price) && price >= 0
    ? price
    : undefined;
}

export function billingIntervalMonths(interval: BillingInterval): number {
  return interval === 'yearly' ? 12 : interval === 'quarterly' ? 3 : 1;
}

/** Display only. Compare like amounts of service in one currency. The full
 * offer price is always the checkout amount, even when unit prices round. */
export function compareBillingRates(
  offer: { priceCents: number; units: number; currency: string },
  reference: { priceCents: number; units: number; currency: string },
  displayUnits = 1
) {
  if (
    !/^[A-Z]{3}$/.test(offer.currency) ||
    offer.currency !== reference.currency ||
    ![
      offer.priceCents,
      reference.priceCents,
      offer.units,
      reference.units,
      displayUnits,
    ].every((n) => Number.isSafeInteger(n) && n > 0)
  )
    return undefined;
  // Cross multiplication can exceed safe integers even for ordinary cent
  // amounts and large packs. Round only the displayed rate, never the saving.
  const price = BigInt(offer.priceCents),
    units = BigInt(offer.units);
  const extended = price * BigInt(displayUnits);
  const rounded = (extended + units / BigInt(2)) / units;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  const baseline = BigInt(reference.priceCents) * units;
  const difference = baseline - price * BigInt(reference.units);
  return {
    displayCents: Number(rounded),
    approximate: extended % units !== BigInt(0),
    savingsPercent:
      difference > BigInt(0)
        ? Number((difference * BigInt(100)) / baseline)
        : 0,
  };
}
