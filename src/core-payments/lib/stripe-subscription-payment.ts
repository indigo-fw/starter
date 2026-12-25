import { stripeBillingInterval } from './stripe-interval';
import { VerifiedStripeMappingError } from './stripe-review';
import { TRPCError } from '@trpc/server';
import type Stripe from 'stripe';
import { z } from 'zod';

import { getPaymentsDeps } from '@/core-payments/deps';
import type { WebhookEvent } from '@/core-payments/types/payment';

// A missing row and an unavailable subscription integration are distinct.
export async function observeStripeSubscription(reference: string | undefined) {
  const read = getPaymentsDeps().readSubscriptionRevision;
  if (!reference || !read) throw new VerifiedStripeMappingError();
  const revision = await read('stripe', reference);
  if (
    revision !== null &&
    (typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision))
  )
    throw new VerifiedStripeMappingError();
  return revision;
}

function validPeriod(start: number, end: number) {
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start > 0 &&
    end > start &&
    Number.isFinite(new Date(end * 1000).getTime())
  );
}

/** Match a single configured membership. A partial list or an unknown price cannot select a plan. */
export function stripeSubscriptionTerms(subscription: Stripe.Subscription) {
  const [item] = subscription.items.data;
  if (
    subscription.items.has_more !== false ||
    subscription.items.data.length !== 1 ||
    !item ||
    item.quantity !== 1 ||
    !item.price?.id ||
    !validPeriod(item.current_period_start, item.current_period_end)
  )
    return;
  const interval = stripeBillingInterval(item.price.recurring);
  const plan = getPaymentsDeps().getPlanByProviderPriceId(
    'stripe',
    item.price.id
  );
  const prices = plan?.providerPrices.stripe;
  if (
    !interval ||
    !plan?.id ||
    !prices ||
    prices[interval] !== item.price.id ||
    Object.values(prices).filter((id) => id === item.price.id).length !== 1
  )
    return;
  return {
    planId: plan.id,
    providerPriceId: item.price.id,
    interval,
    periodStart: new Date(item.current_period_start * 1000),
    periodEnd: new Date(item.current_period_end * 1000),
  };
}

/** Only full, single-plan billing cycles earn a full subscription allowance. */
export function stripeSubscriptionPayment(
  invoice: Stripe.Invoice,
  subscription: Stripe.Subscription
): WebhookEvent {
  const subRef = invoice.parent?.subscription_details?.subscription;
  const subId = typeof subRef === 'string' ? subRef : subRef?.id;
  const item = subscription.items.data[0];
  const line = invoice.lines.data[0];
  const parent = line?.parent?.subscription_item_details;
  const priceRef = line?.pricing?.price_details?.price;
  const priceId = typeof priceRef === 'string' ? priceRef : priceRef?.id;
  const invoiceCustomer =
    typeof invoice.customer === 'string'
      ? invoice.customer
      : invoice.customer?.id;
  const subCustomer =
    typeof subscription.customer === 'string'
      ? subscription.customer
      : subscription.customer.id;
  const terms = stripeSubscriptionTerms(subscription);
  if (
    invoice.status !== 'paid' ||
    subscription.status !== 'active' ||
    !invoice.status_transitions.paid_at ||
    !subId ||
    subId !== subscription.id ||
    !invoiceCustomer ||
    invoiceCustomer !== subCustomer ||
    !['subscription_create', 'subscription_cycle'].includes(
      invoice.billing_reason ?? ''
    ) ||
    invoice.lines.has_more ||
    invoice.lines.data.length !== 1 ||
    !item ||
    !line ||
    !parent ||
    parent.proration ||
    parent.subscription !== subId ||
    parent.subscription_item !== item.id ||
    line.quantity !== 1 ||
    !terms ||
    priceId !== terms.providerPriceId ||
    !validPeriod(line.period.start, line.period.end)
  ) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Paid invoice requires subscription reconciliation',
    });
  }
  const originalCheckout = z
    .string()
    .uuid()
    .safeParse(
      invoice.parent?.subscription_details?.metadata?.billingCheckoutId
    );
  return {
    type: 'subscription.paid',
    ...(invoice.billing_reason === 'subscription_create' &&
      originalCheckout.success && {
        originalCheckoutId: originalCheckout.data,
      }),
    providerSubscriptionId: subId,
    providerCustomerId: invoiceCustomer,
    ...terms,
    // Delayed paid invoices belong to their own cycle, even after the next renewal.
    periodStart: new Date(line.period.start * 1000),
    periodEnd: new Date(line.period.end * 1000),
    paymentReceipt: {
      reference: invoice.id,
      amountCents: invoice.amount_paid,
      currency: invoice.currency,
      paidAt: new Date(invoice.status_transitions.paid_at * 1000),
    },
  };
}
