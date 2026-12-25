import { and, eq, inArray, notInArray, or } from 'drizzle-orm';

import { saasSubscriptions as subs } from '@/core-subscriptions/schema/subscriptions';

/**
 * Providers whose memberships renew because this application charges the stored
 * card. Fixed here, not read from the enabled providers: when credentials go
 * missing, a renewing membership must still not be treated as one that ends.
 */
export const APP_RENEWED_PROVIDERS = ['inovio'];
export const renewedByApp = (providerId: string) =>
  APP_RENEWED_PROVIDERS.includes(providerId);

/** Memberships the renewal schedule leaves alone, because nothing will be charged again. */
export function notRenewing() {
  return or(
    notInArray(subs.providerId, APP_RENEWED_PROVIDERS),
    eq(subs.cancelAtPeriodEnd, true)
  );
}
export function renewing() {
  return and(
    inArray(subs.providerId, APP_RENEWED_PROVIDERS),
    eq(subs.cancelAtPeriodEnd, false)
  );
}
