import { APP_RENEWED_PROVIDERS, renewedByApp } from './app-renewed';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray, sql } from 'drizzle-orm';

import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import { saasSubscriptions as subs } from '@/core-subscriptions/schema/subscriptions';
import type { DrizzleDBOrTx } from '@/server/db';

export const FREE_TRIAL_PROVIDER = 'trial';

/**
 * A purchase and a renewal of the same account must see each other, or both could be
 * paid. Always taken before the account row.
 */
export async function lockMembershipCheckout(
  tx: DrizzleDBOrTx,
  organizationId: string
) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${'subscription-checkout:' + organizationId},0))`
  );
}

async function renewalsOf(providerId: string) {
  return (await getSubscriptionsDeps().getProvider?.(providerId))?.renewals;
}

/**
 * Whether the member may buy a new membership while this one still runs. Only when it
 * cannot renew as it is: its card was declined or is missing, or it never had one.
 * What is left of the paid time moves into the new term.
 */
export async function membershipReplaceable(
  tx: DrizzleDBOrTx,
  sub: typeof subs.$inferSelect
): Promise<boolean> {
  if (sub.providerId === FREE_TRIAL_PROVIDER) return true;
  if (!renewedByApp(sub.providerId) || !sub.providerSubscriptionId)
    return false;
  if (sub.status === 'past_due') return true;
  if (sub.status !== 'active' || sub.cancelAtPeriodEnd) return false;
  const renewals = await renewalsOf(sub.providerId);
  return (
    !!renewals &&
    !(await renewals.hasCard(
      tx,
      sub.organizationId,
      sub.providerSubscriptionId
    ))
  );
}

/** A renewal that is on its way, or whose outcome is not known, comes before a purchase. */
export async function assertNoOpenRenewal(
  tx: DrizzleDBOrTx,
  organizationId: string
) {
  const rows = await tx
    .select({
      id: subs.id,
      providerId: subs.providerId,
      end: subs.currentPeriodEnd,
    })
    .from(subs)
    .where(
      and(
        eq(subs.organizationId, organizationId),
        inArray(subs.providerId, APP_RENEWED_PROVIDERS),
        inArray(subs.status, ['active', 'past_due', 'unpaid'])
      )
    )
    .limit(10);
  for (const row of rows) {
    if (!row.end) continue;
    const charges =
      (await (await renewalsOf(row.providerId))?.list(tx, row.id, row.end)) ??
      [];
    if (charges.some((charge) => charge.status !== 'declined'))
      throw new TRPCError({
        code: 'CONFLICT',
        message:
          'A renewal of your membership is being processed. Check billing again in an hour.',
      });
  }
}
