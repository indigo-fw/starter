import { assertCheckoutAllowed } from './account-policy';
import { verifyCheckoutSession } from './checkout-session';
import {
  applyDiscountInCheckout,
  finalizeDiscountUsage,
} from './discount-service';
import { lockSubscriptionAccount } from './lock-subscription-account';
import {
  FREE_TRIAL_PROVIDER,
  lockMembershipCheckout,
} from './replaceable-membership';
import { getEntitlementSubscription } from './subscription-access';
import { addTokens, broadcastTokenBalance } from './token-service';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray, ne, or } from 'drizzle-orm';

import { DiscountType } from '@/core-payments/types/payment';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import { getBillingConfig } from '@/core-subscriptions/lib/billing-config';
import {
  saasSubscriptionCheckouts as checkouts,
  saasSubscriptions as subs,
} from '@/core-subscriptions/schema/subscriptions';
import {
  BillingCheckoutKind,
  SubscriptionCheckoutStatus as Checkout,
} from '@/core-subscriptions/types/checkout';
import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import { db } from '@/server/db';

const DAY = 86_400_000;

/**
 * A trial from a code that needs no card and no payment. It ends by itself and is never
 * renewed. One use per code and member, and only without a current membership.
 */
export async function startFreeTrial(input: {
  organizationId: string;
  userId: string;
  browserSessionId: string;
  planId: string;
  interval: 'monthly' | 'quarterly' | 'yearly';
  code: string;
  expectedDiscountId?: string;
}): Promise<{ endsAt: Date }> {
  const { organizationId, userId } = input;
  if (
    getBillingConfig().mode === 'tokens' ||
    !getSubscriptionsDeps().getPlan(input.planId)
  )
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Plan not found' });
  const { endsAt, balance } = await withUserWrite(db, userId, async (tx) => {
    // The order every purchase uses, so a trial and a purchase cannot both start.
    await lockMembershipCheckout(tx, organizationId);
    await assertCheckoutAllowed(organizationId, 'checkout', {
      kind: BillingCheckoutKind.SUBSCRIPTION,
      userId,
      tx,
    });
    await verifyCheckoutSession(
      tx,
      organizationId,
      userId,
      input.browserSessionId
    );
    await lockSubscriptionAccount(tx, organizationId);
    const [open] = await tx
      .select({ id: checkouts.id })
      .from(checkouts)
      .where(
        and(
          eq(checkouts.organizationId, organizationId),
          inArray(checkouts.status, [
            Checkout.CREATING,
            Checkout.PENDING,
            Checkout.REVIEW,
          ])
        )
      )
      .limit(1);
    const [live] = await tx
      .select({ id: subs.id })
      .from(subs)
      .where(
        and(
          eq(subs.organizationId, organizationId),
          or(
            inArray(subs.status, ['active', 'past_due', 'paused']),
            and(
              eq(subs.status, 'trialing'),
              ne(subs.providerId, FREE_TRIAL_PROVIDER)
            )
          )
        )
      )
      .limit(1);
    const now = new Date();
    if (
      open ||
      live ||
      (await getEntitlementSubscription(organizationId, now, { tx }))
    )
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'A free trial needs an account without a membership',
      });
    const applied = await applyDiscountInCheckout(tx, {
      code: input.code,
      userId,
      planId: input.planId,
      interval: input.interval,
      expectedDiscountId: input.expectedDiscountId,
      expectedDiscountPriceCents: 0,
    });
    const { type, trialDays, trialTokens = 0 } = applied.discount;
    if (type !== DiscountType.FREE_TRIAL || !trialDays)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'This code is not a free trial',
      });
    const endsAt = new Date(now.getTime() + trialDays * DAY),
      id = crypto.randomUUID();
    await tx.insert(subs).values({
      id,
      organizationId,
      providerId: FREE_TRIAL_PROVIDER,
      providerCustomerId: 'trial:' + organizationId,
      planId: input.planId,
      interval: input.interval,
      status: 'trialing',
      currentPeriodStart: now,
      currentPeriodEnd: endsAt,
      trialEnd: endsAt,
      cancelAtPeriodEnd: true,
      // The trial brings its own tokens, so the plan's monthly grant is already served.
      lastGrantPeriodKey: now.toISOString().slice(0, 10),
    });
    await finalizeDiscountUsage(tx, applied.usageId, 'trial:' + id);
    const balance =
      trialTokens > 0
        ? await addTokens(
            organizationId,
            trialTokens,
            'subscription_grant',
            { subscriptionId: id, planId: input.planId },
            { bucket: 'purchased', tx }
          )
        : null;
    return { endsAt, balance };
  });
  if (balance !== null) broadcastTokenBalance(organizationId, balance);
  return { endsAt };
}
