import { TRPCError } from '@trpc/server';
import type Stripe from 'stripe';

import {
  checkoutReferenceSchema,
  inspectionUnavailable,
} from '@/core-payments/lib/checkout-inspection';
import {
  stripeCheckoutPurchaseAmounts,
  stripeInvoicePurchaseAmounts,
} from '@/core-payments/lib/stripe-purchase-amounts';
import {
  observeStripeSubscription,
  stripeSubscriptionPayment,
  stripeSubscriptionTerms,
} from '@/core-payments/lib/stripe-subscription-payment';
import type {
  CheckoutInspection,
  CheckoutInspectionRequest,
  WebhookEvent,
} from '@/core-payments/types/payment';

const objectId = (value: string | { id: string } | null | undefined) =>
  typeof value === 'string' ? value : value?.id;
function requireCharge(
  intent: Stripe.PaymentIntent,
  amount: number,
  currency: string,
  customer?: string
) {
  const charge = intent.latest_charge;
  if (
    intent.status !== 'succeeded' ||
    intent.amount_received !== amount ||
    intent.currency !== currency ||
    (customer && objectId(intent.customer) !== customer) ||
    !charge ||
    typeof charge === 'string' ||
    objectId(charge.payment_intent) !== intent.id ||
    !charge.paid ||
    charge.status !== 'succeeded' ||
    charge.amount !== amount ||
    charge.currency !== currency
  )
    inspectionUnavailable(
      'Processor settlement and charge require financial reconciliation'
    );
  return charge;
}

/** Authenticated SDK reads only. No checkout creation, capture, refund or event-signature simulation. */
export async function inspectStripeCheckout(
  stripe: Stripe,
  request: CheckoutInspectionRequest
): Promise<CheckoutInspection> {
  const reference = checkoutReferenceSchema.parse(request.providerReference);
  if (!/^cs_[A-Za-z0-9_]+$/.test(reference))
    inspectionUnavailable('Expected a Stripe checkout session reference');
  const session = await stripe.checkout.sessions.retrieve(reference, {
    expand: ['payment_intent.latest_charge'],
  });
  if (
    session.id !== reference ||
    (session.mode !== 'payment' && session.mode !== 'subscription')
  )
    inspectionUnavailable('Unexpected processor checkout identity or mode');
  const base = {
    providerReference: reference,
    mode: session.mode,
    metadata: session.metadata ?? {},
  };
  const pending: CheckoutInspection = { ...base, state: 'pending' };
  const unknown: CheckoutInspection = { ...base, state: 'unknown' };
  if (session.status === 'expired' && session.payment_status === 'unpaid') {
    const intent = session.payment_intent;
    if (
      intent &&
      typeof intent !== 'string' &&
      ['processing', 'succeeded', 'requires_capture'].includes(intent.status)
    )
      return unknown;
    return {
      ...base,
      state: 'failed',
      event: {
        type: 'payment.failed',
        checkoutPaymentStatus: 'failed',
        organizationId: base.metadata.orgId,
        planId: base.metadata.planId,
        providerData: { metadata: base.metadata },
      },
    };
  }
  if (session.mode === 'payment') {
    if (session.payment_status !== 'paid') return pending;
    const intent = session.payment_intent,
      amount = session.amount_total,
      currency = session.currency;
    if (!intent || typeof intent === 'string' || !amount || !currency)
      inspectionUnavailable('Paid checkout has incomplete payment evidence');
    const charge = requireCharge(intent, amount, currency);
    if (charge.disputed) return unknown;
    const refunded = charge.refunded && charge.amount_refunded === amount;
    if (charge.amount_refunded !== 0 && !refunded) return unknown;
    const state = refunded ? 'refunded' : 'accepted';
    const receipt = {
      reference: intent.id,
      amountCents: amount,
      currency,
      paidAt: new Date(charge.created * 1000),
    };
    const paymentAmounts =
      !refunded && charge.captured && charge.amount_captured === amount
        ? stripeCheckoutPurchaseAmounts(session, receipt)
        : undefined;
    return {
      ...base,
      state,
      event: {
        type: refunded ? 'payment.refunded' : 'payment.completed',
        checkoutPaymentStatus: state,
        organizationId: base.metadata.orgId,
        paymentReceipt: receipt,
        ...(paymentAmounts && { paymentAmounts }),
        providerData: { metadata: base.metadata },
      },
    };
  }
  if (!['paid', 'no_payment_required'].includes(session.payment_status))
    return pending;
  const subscriptionId = objectId(session.subscription),
    customer = objectId(session.customer);
  if (!subscriptionId || !customer)
    inspectionUnavailable(
      'Subscription checkout has incomplete processor identity'
    );
  const subscriptionRevision = await observeStripeSubscription(subscriptionId);
  const subscription = await stripe.subscriptions.retrieve(subscriptionId),
    terms = stripeSubscriptionTerms(subscription);
  if (
    subscription.id !== subscriptionId ||
    !terms ||
    objectId(subscription.customer) !== customer ||
    base.metadata.planId !== terms.planId
  )
    inspectionUnavailable(
      'Subscription checkout product or account requires reconciliation'
    );
  const activation: WebhookEvent = {
    type: 'subscription.activated',
    subscriptionRevision,
    organizationId: base.metadata.orgId,
    ...terms,
    status: subscription.status,
    providerSubscriptionId: subscription.id,
    providerCustomerId: customer,
    providerData: { ...base.metadata },
  };
  if (session.payment_status === 'no_payment_required')
    return subscription.status === 'trialing'
      ? { ...base, state: 'trial', event: activation }
      : unknown;
  const invoiceId = objectId(session.invoice);
  if (!invoiceId)
    inspectionUnavailable(
      'Paid subscription checkout is missing its original invoice'
    );
  const invoice = await stripe.invoices.retrieve(invoiceId);
  if (invoice.id !== invoiceId)
    inspectionUnavailable('Processor returned a different original invoice');
  if (
    base.metadata.exactFirstCharge === 'true' &&
    invoice.billing_reason !== 'subscription_create'
  )
    return unknown;
  let paid: WebhookEvent;
  try {
    paid = stripeSubscriptionPayment(invoice, subscription);
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'PRECONDITION_FAILED')
      return unknown;
    throw error;
  }
  // A historical checkout must not grant a later renewed term or a different customer's invoice.
  if (
    paid.periodStart?.getTime() !== activation.periodStart?.getTime() ||
    paid.periodEnd?.getTime() !== activation.periodEnd?.getTime() ||
    paid.providerCustomerId !== customer ||
    paid.planId !== base.metadata.planId ||
    !paid.paymentReceipt ||
    paid.paymentReceipt.amountCents <= 0
  )
    return unknown;
  const payments = await stripe.invoicePayments.list({
    invoice: invoiceId,
    status: 'paid',
    limit: 2,
  });
  const payment = payments.data[0];
  if (
    payments.has_more ||
    payments.data.length !== 1 ||
    !payment ||
    objectId(payment.invoice) !== invoiceId ||
    payment.amount_paid !== invoice.amount_paid ||
    payment.currency !== invoice.currency ||
    payment.payment.type !== 'payment_intent'
  )
    return unknown;
  const intentId = objectId(payment.payment.payment_intent);
  if (!intentId) return unknown;
  const intent = await stripe.paymentIntents.retrieve(intentId, {
      expand: ['latest_charge'],
    }),
    charge = requireCharge(
      intent,
      invoice.amount_paid,
      invoice.currency,
      customer
    );
  if (intent.id !== intentId)
    inspectionUnavailable(
      'Processor returned a different invoice payment intent'
    );
  // Subscription refunds and partial settlements need their separate entitlement policy.
  if (charge.disputed || charge.amount_refunded !== 0) return unknown;
  const paymentAmounts =
    charge.captured && charge.amount_captured === invoice.amount_paid
      ? stripeInvoicePurchaseAmounts(invoice, paid.paymentReceipt)
      : undefined;
  return {
    ...base,
    state: 'accepted',
    event: {
      ...activation,
      checkoutPaymentStatus: 'accepted',
      paymentReceipt: paid.paymentReceipt,
      ...(paymentAmounts && { paymentAmounts }),
      providerData: { ...base.metadata, amountCents: invoice.amount_paid },
    },
  };
}
