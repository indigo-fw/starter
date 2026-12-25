import { keepOneRenewal } from './app-renewals';
import { getBillingConfig } from './billing-config';
import { linkVerifiedActivatedCheckout } from './checkout-payment-link';
import { confirmPaidSubscriptionCheckout } from './checkout-reconciliation';
/**
 * Reusable subscription webhook handler.
 *
 * Extracted from the stripe/nowpayments webhook routes so the project-layer
 * route files only need a dynamic import, not static deps on core-subscriptions.
 */
import { finalizeUsage } from './discount-service';
import {
  grantPaidSubscriptionTokens,
  validatePaidSubscription,
} from './paid-subscription-grants';
import { getPlanIntervalPrice } from './plan-interval';
import { endRefundedTerm } from './refunded-term';
import {
  finishSubscriptionCheckout,
  observeSubscriptionCheckout,
} from './subscription-checkout';
import {
  activateSubscription,
  cancelSubscription,
  updateSubscription,
} from './subscription-service';
import {
  grantSubscriptionTokensForOrg,
  isYearlyPeriodLength,
} from './token-grants';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';

import type { WebhookEvent } from '@/core-payments/types/payment';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import { CheckoutPaymentStatus } from '@/core-subscriptions/types/checkout';
import { tagSubscriber } from '@/core/lib/email-list/index';
import { logAudit } from '@/core/lib/infra/audit';
import { createLogger } from '@/core/lib/infra/logger';
import { invalidateStats } from '@/core/lib/infra/stats-cache';
import { runHook } from '@/core/lib/module/module-hooks';
import {
  NotificationCategory,
  NotificationType,
} from '@/core/types/notifications';
import { db } from '@/server/db';
import { user } from '@/server/db/schema';
import { member } from '@/server/db/schema/organization';

const logger = createLogger('subscription-webhook-handler');

const BILLING_SETTINGS_URL = '/account/billing';

export interface SubscriptionWebhookParams {
  event: WebhookEvent;
  providerId: string;
}

/**
 * Infer the billing interval from the provider price ID, falling back to the
 * period length (e.g. NOWPayments one-time payments carry no price ID but a
 * 365-day period). Undefined when the event carries no signal at all.
 */
function inferInterval(
  event: WebhookEvent,
  providerId: string,
  deps: ReturnType<typeof getSubscriptionsDeps>
): 'monthly' | 'quarterly' | 'yearly' | undefined {
  if (event.providerPriceId) {
    const prices = deps.getPlanByProviderPriceId(
      providerId,
      event.providerPriceId
    )?.providerPrices[providerId];
    if (prices?.yearly === event.providerPriceId) return 'yearly';
    if (prices?.monthly === event.providerPriceId) return 'monthly';
    if (prices?.quarterly === event.providerPriceId) return 'quarterly';
  }
  if (event.interval) return event.interval;
  if (event.periodStart && event.periodEnd) {
    return isYearlyPeriodLength(event.periodStart, event.periodEnd)
      ? 'yearly'
      : 'monthly';
  }
  return undefined;
}

/**
 * Handle a subscription-related webhook event.
 * Called from both the Stripe and NOWPayments webhook routes.
 */
export async function handleSubscriptionWebhookEvent({
  event,
  providerId,
}: SubscriptionWebhookParams): Promise<void> {
  const deps = getSubscriptionsDeps();
  const providerData = event.providerData as
    Record<string, unknown> | undefined;

  const identity = {
    organizationId: event.organizationId,
    providerCustomerId: event.providerCustomerId,
    subscriptionId: event.subscriptionId,
    ...(event.subscriptionRevision !== undefined && {
      revision: event.subscriptionRevision,
    }),
  };
  switch (event.type) {
    case 'subscription.paid': {
      if (!getBillingConfig().rollingTokenGrant) break;
      if (
        !event.providerSubscriptionId ||
        !event.paymentReceipt ||
        !event.planId ||
        !event.interval ||
        !event.periodStart ||
        !event.periodEnd
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Incomplete subscription payment evidence',
        });
      }
      await grantPaidSubscriptionTokens({
        providerId,
        providerSubscriptionId: event.providerSubscriptionId,
        ...identity,
        providerPriceId: event.providerPriceId,
        planId: event.planId,
        interval: event.interval,
        periodStart: event.periodStart,
        periodEnd: event.periodEnd,
        receipt: event.paymentReceipt,
      });
      await confirmPaidSubscriptionCheckout(event, providerId);
      break;
    }
    case 'subscription.activated': {
      const inferredInterval = inferInterval(event, providerId, deps);
      const pricePlan = event.providerPriceId
        ? deps.getPlanByProviderPriceId(providerId, event.providerPriceId)
        : undefined;
      if (
        !event.organizationId?.trim() ||
        !event.planId?.trim() ||
        event.planId !== event.planId.trim() ||
        !inferredInterval ||
        !event.periodStart ||
        !event.periodEnd ||
        !(event.periodEnd > event.periodStart) ||
        (event.status !== undefined &&
          event.status !== 'active' &&
          event.status !== 'trialing') ||
        (event.interval !== undefined && event.interval !== inferredInterval) ||
        (event.providerPriceId !== undefined &&
          (pricePlan?.id !== event.planId ||
            pricePlan.providerPrices[providerId]?.[inferredInterval] !==
              event.providerPriceId))
      )
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Incomplete or conflicting subscription activation terms',
        });

      // Verify receipt shape and grant policy before recording checkout or discount state.
      const paidPolicy = getBillingConfig().rollingTokenGrant;
      if (paidPolicy && event.paymentReceipt && event.status === 'trialing')
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Trial and payment evidence conflict',
        });
      const recovered =
        paidPolicy && event.paymentReceipt
          ? validatePaidSubscription({
              providerId,
              providerSubscriptionId: event.providerSubscriptionId,
              organizationId: event.organizationId,
              subscriptionId: event.subscriptionId,
              providerCustomerId: event.providerCustomerId,
              providerPriceId: event.providerPriceId,
              planId: event.planId,
              interval: event.interval,
              periodStart: event.periodStart,
              periodEnd: event.periodEnd,
              tokens: event.paidTokens,
              receipt: event.paymentReceipt,
            }).input
          : undefined;

      const checkout = await observeSubscriptionCheckout(event, providerId);

      const activation = await activateSubscription(
        {
          subscriptionId: event.subscriptionId,
          organizationId: event.organizationId,
          planId: event.planId,
          providerId,
          interval: inferredInterval,
          providerCustomerId: event.providerCustomerId ?? '',
          providerSubscriptionId: event.providerSubscriptionId,
          providerPriceId: event.providerPriceId,
          status: event.status,
          periodStart: event.periodStart,
          periodEnd: event.periodEnd,
        },
        checkout?.firstChargeOwnerId
          ? { checkoutId: checkout.id, ownerId: checkout.firstChargeOwnerId }
          : undefined,
        'webhook',
        event.subscriptionRevision
      );

      // Finalize discount usage if one was applied at checkout
      const discountUsageId =
        checkout?.discountUsageId ??
        (providerData?.discountUsageId as string | undefined);
      if (discountUsageId) {
        await finalizeUsage(
          discountUsageId,
          event.providerSubscriptionId ?? '',
          ...(checkout ? ([checkout.id] as const) : [])
        );
      }

      if (recovered) {
        await grantPaidSubscriptionTokens({
          ...recovered,
          subscriptionId: activation.subscriptionId,
        });
      }

      // Credit the plan's monthly tokens immediately (idempotent; the daily
      // token-grants cron covers later months of yearly subscriptions)
      await grantSubscriptionTokensForOrg(event.organizationId, {
        providerId,
        subscriptionId: activation.subscriptionId,
      });

      const fulfilled = await finishSubscriptionCheckout(
        checkout?.id ?? null,
        event.organizationId,
        activation.subscriptionId
      );
      if (
        fulfilled &&
        checkout &&
        paidPolicy &&
        event.checkoutPaymentStatus === CheckoutPaymentStatus.ACCEPTED &&
        event.providerCheckoutReference &&
        event.paymentReceipt &&
        event.paymentReceipt.amountCents > 0
      ) {
        await linkVerifiedActivatedCheckout(
          db,
          checkout.ownerId,
          {
            checkoutId: checkout.id,
            organizationId: event.organizationId,
            providerId,
            providerCheckoutReference: event.providerCheckoutReference,
            subscriptionId: activation.subscriptionId,
            receipt: event.paymentReceipt,
          },
          event.paymentAmounts
        );
      }

      await keepOneRenewal(
        event.organizationId,
        activation.subscriptionId,
        providerId
      );

      logAudit({
        db,
        userId: 'system',
        action: 'subscription.created',
        entityType: 'subscription',
        entityId: event.providerSubscriptionId ?? 'unknown',
        metadata: {
          orgId: event.organizationId,
          planId: event.planId,
          provider: providerId,
        },
      });

      deps.sendOrgNotification(event.organizationId, {
        title: 'Subscription activated',
        body: `Your subscription to the ${event.planId} plan is now active.`,
        type: NotificationType.SUCCESS,
        category: NotificationCategory.BILLING,
        actionUrl: BILLING_SETTINGS_URL,
      });

      // Record affiliate conversion (via module hooks registry)
      const checkoutUserId = providerData?.userId as string | undefined;
      if (checkoutUserId) {
        const amountCents =
          (providerData?.amountCents as number | undefined) ??
          (pricePlan
            ? (getPlanIntervalPrice(pricePlan, inferredInterval) ?? 0)
            : 0);
        runHook(
          'payment.conversion',
          checkoutUserId,
          event.providerSubscriptionId ?? 'unknown',
          amountCents
        );
      }

      // Tag subscriber in email list
      if (checkoutUserId) {
        const [tagUser] = await db
          .select({ email: user.email })
          .from(user)
          .where(eq(user.id, checkoutUserId))
          .limit(1);
        if (tagUser?.email) {
          tagSubscriber(tagUser.email, [event.planId]);
        }
      }

      invalidateStats('billing');
      break;
    }

    case 'subscription.updated': {
      // Rolling grants fulfil from paid invoices; one the provider could not
      // map to a full plan cycle needs a human, not a silent no-op.
      if (
        getBillingConfig().rollingTokenGrant &&
        typeof providerData?.unreconciledPaidInvoice === 'string'
      )
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Paid invoice requires subscription reconciliation',
        });
      if (!event.providerSubscriptionId) break;

      const updatedOrgId = await updateSubscription(
        providerId,
        event.providerSubscriptionId,
        {
          planId: event.planId,
          interval: inferInterval(event, providerId, deps),
          status: event.status,
          providerPriceId: event.providerPriceId,
          periodStart: event.periodStart,
          periodEnd: event.periodEnd,
          cancelAtPeriodEnd: event.cancelAtPeriodEnd,
        },
        'webhook',
        identity
      );

      // Monthly-interval renewals arrive as subscription.updated with a new
      // period start — credit the new month's tokens right away (idempotent)
      if (updatedOrgId) {
        await grantSubscriptionTokensForOrg(updatedOrgId, {
          providerId,
          providerSubscriptionId: event.providerSubscriptionId,
        });
      }

      invalidateStats('billing');
      break;
    }

    case 'subscription.canceled': {
      if (!event.providerSubscriptionId) break;

      const cancellation = await cancelSubscription(
        providerId,
        event.providerSubscriptionId,
        identity
      );
      if (!cancellation) break;
      const { organizationId: orgId, retained } = cancellation;

      invalidateStats('billing');

      if (orgId) {
        deps.sendOrgNotification(orgId, {
          title: 'Subscription canceled',
          body: retained
            ? 'Your subscription has been canceled. Your current plan continues until the end of the paid period.'
            : 'Your subscription has been canceled.',
          type: NotificationType.WARNING,
          category: NotificationCategory.BILLING,
          actionUrl: BILLING_SETTINGS_URL,
        });

        if (retained) break;
        // Tag org owner as churned
        const owners = await db
          .select({ email: user.email })
          .from(member)
          .innerJoin(user, eq(member.userId, user.id))
          .where(
            and(eq(member.organizationId, orgId), eq(member.role, 'owner'))
          )
          .limit(2);
        const owner = owners[0];
        if (owners.length === 1 && owner?.email) {
          tagSubscriber(owner.email, ['churned']);
        }
      }
      break;
    }

    case 'payment.failed': {
      const checkout = await observeSubscriptionCheckout(event, providerId);
      if (event.checkoutPaymentStatus === CheckoutPaymentStatus.FAILED) {
        // Expiring an abandoned checkout says nothing about an existing membership.
        if (
          !checkout ||
          !event.organizationId ||
          (providerId === 'nowpayments' &&
            providerData?.payment_status === 'expired') ||
          providerData?._eventType === 'checkout.session.expired'
        )
          break;
        deps.sendOrgNotification(event.organizationId, {
          title: 'Checkout incomplete',
          body: 'This checkout did not complete. Check your billing history before trying again.',
          type: NotificationType.WARNING,
          category: NotificationCategory.BILLING,
          actionUrl: BILLING_SETTINGS_URL,
        });
        break;
      }
      // Stripe provides providerSubscriptionId; NOWPayments only provides organizationId
      const failedOrgId = event.providerSubscriptionId
        ? await updateSubscription(
            providerId,
            event.providerSubscriptionId,
            {
              status: 'past_due',
              observedPeriod: {
                periodStart: event.periodStart,
                periodEnd: event.periodEnd,
              },
            },
            'webhook',
            identity
          )
        : event.organizationId;

      if (!failedOrgId) break;

      if (event.providerSubscriptionId) invalidateStats('billing');

      deps.sendOrgNotification(failedOrgId, {
        title: 'Payment failed',
        body: 'Payment failed for your subscription. Please update your payment method to avoid service interruption.',
        type: NotificationType.ERROR,
        category: NotificationCategory.BILLING,
        actionUrl: BILLING_SETTINGS_URL,
      });
      break;
    }

    case 'payment.refunded': {
      if (!event.organizationId) break;
      const ended =
        event.endsPaidTerm &&
        (await endRefundedTerm(event, providerId, event.organizationId));

      // Claw back the affiliate commission recorded at checkout. Only when the
      // refund can be tied to the buyer — a charge without our metadata (the
      // provider strips it on partial refunds) has nothing to attribute.
      const refundMetadata = providerData?.metadata as
        Record<string, string> | undefined;
      const refundUserId =
        (providerData?.userId as string | undefined) ?? refundMetadata?.userId;
      const amountRefunded = providerData?.amountRefunded;
      if (refundUserId && typeof amountRefunded === 'number') {
        runHook(
          'payment.refund',
          refundUserId,
          event.providerSubscriptionId ?? 'unknown',
          amountRefunded
        );
      }

      deps.sendOrgNotification(event.organizationId, {
        title: 'Payment refunded',
        body: ended
          ? 'Your payment has been refunded and the membership it paid for has ended.'
          : 'Your payment has been refunded.',
        type: NotificationType.WARNING,
        category: NotificationCategory.BILLING,
        actionUrl: BILLING_SETTINGS_URL,
      });
      break;
    }

    default:
      logger.info('Unhandled subscription webhook event', {
        type: event.type,
        providerId,
      });
  }
}
