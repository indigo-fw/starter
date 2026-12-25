import type { BillingInterval } from '../types/payment';

/** Use provider recurrence, never a prorated/trial period's duration. */
export function stripeBillingInterval(
  recurring: { interval: string; interval_count: number } | null | undefined
): BillingInterval | undefined {
  if (recurring?.interval === 'month') {
    if (recurring.interval_count === 1) return 'monthly';
    if (recurring.interval_count === 3) return 'quarterly';
  }
  if (recurring?.interval === 'year' && recurring.interval_count === 1)
    return 'yearly';
  return undefined;
}
