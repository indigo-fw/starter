import { closedSubscription } from './subscription-period';
import { and, desc, eq } from 'drizzle-orm';

import type { WebhookEvent } from '@/core-payments/types/payment';
import {
  saasSubscriptionPaymentGrants as grants,
  saasSubscriptions as subs,
} from '@/core-subscriptions/schema/subscriptions';
import { sendStaffAlert } from '@/core/lib/email/staff-alert';
import { invalidateStats } from '@/core/lib/infra/stats-cache';
import { db } from '@/server/db';

/**
 * Money for a membership went back, by refund or chargeback. The membership ends
 * now and never renews. Only the payment of the current term does that: a refund
 * of an older term leaves a later paid one alone and is shown to staff.
 */
export async function endRefundedTerm(
  event: WebhookEvent,
  providerId: string,
  organizationId: string
): Promise<boolean> {
  const reference = event.paymentReceipt?.reference;
  if (!event.providerSubscriptionId || !reference) return false;
  const target = and(
    eq(subs.providerId, providerId),
    eq(subs.providerSubscriptionId, event.providerSubscriptionId),
    eq(subs.organizationId, organizationId)
  );
  const outcome = await db.transaction(async (tx) => {
    // Like a cancellation this only takes access away, so a fenced account may do it too.
    const [sub] = await tx
      .select({ id: subs.id, status: subs.status })
      .from(subs)
      .where(target)
      .limit(1)
      .for('update');
    if (!sub || closedSubscription(sub.status)) return 'closed';
    const [latest] = await tx
      .select({ reference: grants.paymentReference })
      .from(grants)
      .where(eq(grants.subscriptionId, sub.id))
      .orderBy(desc(grants.periodEnd), desc(grants.paidAt))
      .limit(1);
    if (latest?.reference !== reference) return 'older';
    await tx
      .update(subs)
      .set({
        status: 'refunded',
        cancelAtPeriodEnd: true,
        gracePeriodEndsAt: null,
        updatedAt: new Date(),
      })
      .where(eq(subs.id, sub.id));
    return 'ended';
  });
  if (outcome === 'ended') {
    invalidateStats('billing');
    return true;
  }
  if (outcome === 'older')
    await sendStaffAlert(
      'membership-refund',
      new Error('A payment of an earlier membership term was refunded'),
      undefined,
      { kind: 'money-event', diagnostics: { providerId, reference } }
    );
  return false;
}
