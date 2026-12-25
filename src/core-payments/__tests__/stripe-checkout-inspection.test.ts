import type Stripe from 'stripe';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { inspectStripeCheckout } from '@/core-payments/lib/stripe-checkout-inspection';
import { StripeProvider } from '@/core-payments/providers/stripe-provider';

const revision = vi.hoisted(() =>
  vi.fn(async (_provider: string, _ref: string): Promise<string | null> => null)
);
vi.mock('@/core-payments/deps', () => ({
  getPaymentsDeps: () => ({
    readSubscriptionRevision: revision,
    getPlanByProviderPriceId: (_provider: string, price: string) =>
      price === 'price_test'
        ? { id: 'pro', providerPrices: { stripe: { monthly: 'price_test' } } }
        : undefined,
  }),
}));
vi.mock('@/core-payments/lib/stripe', () => ({
  getStripe: () => null,
  requireStripe: () => sdk,
  getOrCreateStripeCustomer: vi.fn(),
}));
const metadata = {
  billingCheckoutId: crypto.randomUUID(),
  orgId: crypto.randomUUID(),
  userId: crypto.randomUUID(),
  planId: 'pro',
};
function fixture() {
  const charge = {
    id: 'ch_test',
    payment_intent: 'pi_test',
    amount: 900,
    currency: 'usd',
    paid: true,
    captured: true,
    amount_captured: 900,
    status: 'succeeded',
    amount_refunded: 0,
    refunded: false,
    disputed: false,
    created: 1793491260,
  };
  const intent = {
    id: 'pi_test',
    status: 'succeeded',
    amount_received: 900,
    currency: 'usd',
    customer: 'cus_test',
    latest_charge: charge,
  };
  const session = {
    id: 'cs_test',
    mode: 'payment',
    status: 'complete',
    payment_status: 'paid',
    payment_intent: intent as unknown,
    subscription: null as string | null,
    customer: null as string | null,
    invoice: null as string | null,
    metadata,
    amount_total: 900,
    currency: 'usd',
    total_details: { amount_tax: 0, amount_shipping: 0 },
    shipping_cost: null,
  };
  const subscription = {
    id: 'sub_test',
    status: 'active',
    customer: 'cus_test',
    items: {
      has_more: false,
      data: [
        {
          id: 'si_test',
          quantity: 1,
          price: {
            id: 'price_test',
            recurring: { interval: 'month', interval_count: 1 },
          },
          current_period_start: 1793491200,
          current_period_end: 1796083200,
        },
      ],
    },
  };
  const invoice = {
    id: 'in_test',
    customer: 'cus_test',
    status: 'paid',
    billing_reason: 'subscription_create',
    amount_paid: 900,
    amount_due: 900,
    amount_overpaid: 0,
    amount_remaining: 0,
    amount_shipping: 0,
    starting_balance: 0,
    ending_balance: 0,
    pre_payment_credit_notes_amount: 0,
    post_payment_credit_notes_amount: 0,
    total: 900,
    total_excluding_tax: 810,
    total_taxes: [{ amount: 90 }],
    shipping_cost: null,
    currency: 'usd',
    status_transitions: { paid_at: 1793491260 },
    parent: { subscription_details: { subscription: 'sub_test' } },
    lines: {
      has_more: false,
      data: [
        {
          quantity: 1,
          period: { start: 1793491200, end: 1796083200 },
          parent: {
            subscription_item_details: {
              proration: false,
              subscription: 'sub_test',
              subscription_item: 'si_test',
            },
          },
          pricing: { price_details: { price: 'price_test' } },
        },
      ],
    },
  };
  const payments = {
    has_more: false,
    data: [
      {
        id: 'inpay_test',
        invoice: 'in_test',
        amount_paid: 900,
        currency: 'usd',
        payment: { type: 'payment_intent', payment_intent: 'pi_test' },
      },
    ],
  };
  return { charge, intent, session, subscription, invoice, payments };
}
let f: ReturnType<typeof fixture>;
const sdk = {
  webhooks: { constructEvent: vi.fn() },
  checkout: { sessions: { retrieve: vi.fn(), create: vi.fn() } },
  subscriptions: { retrieve: vi.fn() },
  invoices: { retrieve: vi.fn() },
  invoicePayments: { list: vi.fn() },
  paymentIntents: { retrieve: vi.fn() },
};
beforeEach(() => {
  f = fixture();
  vi.clearAllMocks();
  sdk.checkout.sessions.retrieve.mockImplementation(async () => f.session);
  sdk.subscriptions.retrieve.mockImplementation(async () => f.subscription);
  sdk.invoices.retrieve.mockImplementation(async () => f.invoice);
  sdk.invoicePayments.list.mockImplementation(async () => f.payments);
  sdk.paymentIntents.retrieve.mockImplementation(async () => f.intent);
});
afterEach(() => vi.unstubAllEnvs());
const inspect = () =>
  inspectStripeCheckout(sdk as unknown as Stripe, {
    providerReference: 'cs_test',
  });
function recurring() {
  f.session.mode = 'subscription';
  f.session.payment_intent = null;
  f.session.subscription = 'sub_test';
  f.session.customer = 'cus_test';
  f.session.invoice = 'in_test';
}
it('returns only accounting facts for an erased first-charge checkout', async () => {
  recurring();
  const exact = {
    ...metadata,
    exactFirstCharge: 'true',
    discountUsageId: 'usage-fixture',
  };
  f.session.metadata = exact;
  const provider = new StripeProvider();
  const request = {
    providerReference: 'cs_test',
    expectedCheckoutId: metadata.billingCheckoutId,
  };
  expect(await provider.inspectErasedCheckout(request)).toEqual({
    state: 'accepted',
    providerReference: 'cs_test',
    checkoutId: metadata.billingCheckoutId,
    organizationId: metadata.orgId,
    planId: 'pro',
    discountUsageId: 'usage-fixture',
    exactFirstCharge: true,
    amountCents: 900,
    currency: 'usd',
    interval: 'monthly',
    paymentReference: 'in_test',
  });
  f.session.status = 'expired';
  f.session.payment_status = 'unpaid';
  expect(await provider.inspectErasedCheckout(request)).toMatchObject({
    state: 'failed',
  });
  expect(sdk.checkout.sessions.create).not.toHaveBeenCalled();
});
it('uses an inspected original charge for exact first-charge webhook settlement', async () => {
  recurring();
  const exactMetadata = { ...metadata, exactFirstCharge: 'true' };
  f.session.metadata = exactMetadata;
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local');
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'synthetic');
  sdk.webhooks.constructEvent.mockReturnValue({
    id: 'evt_first_charge',
    livemode: false,
    type: 'checkout.session.completed',
    data: {
      object: { ...f.session, amount_total: 200, metadata: exactMetadata },
    },
  });
  const callback = () =>
    new StripeProvider().handleWebhook(
      new Request('http://localhost/webhook', {
        method: 'POST',
        headers: { 'stripe-signature': 'synthetic' },
        body: '{}',
      })
    );
  await expect(callback()).resolves.toMatchObject({
    type: 'subscription.activated',
    subscriptionRevision: null,
    providerCheckoutReference: 'cs_test',
    paymentReceipt: { reference: 'in_test', amountCents: 900, currency: 'usd' },
    providerData: {
      _eventId: 'evt_first_charge',
      billingCheckoutId: metadata.billingCheckoutId,
    },
  });
  f.invoice.billing_reason = 'subscription_cycle';
  await expect(callback()).rejects.toThrow(
    'Original first-charge invoice requires reconciliation'
  );
  f.invoice.billing_reason = 'subscription_create';
  f.session.metadata = {
    ...exactMetadata,
    billingCheckoutId: crypto.randomUUID(),
  };
  await expect(callback()).rejects.toThrow(
    'Original first-charge invoice requires reconciliation'
  );
});
it('returns stable one-time evidence from the retrieved settled intent and charge', async () => {
  expect(await inspect()).toMatchObject({
    state: 'accepted',
    providerReference: 'cs_test',
    event: {
      type: 'payment.completed',
      organizationId: metadata.orgId,
      paymentReceipt: {
        reference: 'pi_test',
        amountCents: 900,
        currency: 'usd',
        paidAt: new Date(1793491260000),
      },
      paymentAmounts: { reference: 'pi_test', taxCents: 0, shippingCents: 0 },
    },
  });
  expect(sdk.checkout.sessions.create).not.toHaveBeenCalled();
});
it('returns a full pack refund with the same original payment reference', async () => {
  f.charge.refunded = true;
  f.charge.amount_refunded = 900;
  expect(await inspect()).toMatchObject({
    state: 'refunded',
    event: {
      type: 'payment.refunded',
      paymentReceipt: { reference: 'pi_test', amountCents: 900 },
    },
  });
});
it.each(['partial', 'dispute'] as const)(
  'keeps %s money unresolved instead of treating it as a full credit or refund',
  async (reason) => {
    if (reason === 'partial') f.charge.amount_refunded = 100;
    else f.charge.disputed = true;
    expect(await inspect()).toMatchObject({ state: 'unknown' });
    expect((await inspect()).event).toBeUndefined();
  }
);
it('keeps unpaid checkout pending and requires explicit processor expiration before failing it', async () => {
  f.session.payment_status = 'unpaid';
  f.session.status = 'open';
  f.session.payment_intent = null;
  expect(await inspect()).toMatchObject({ state: 'pending' });
  f.session.status = 'expired';
  expect(await inspect()).toMatchObject({
    state: 'failed',
    event: { type: 'payment.failed', checkoutPaymentStatus: 'failed' },
  });
});
it('does not fail an expired-looking session with a processing intent', async () => {
  f.session.payment_status = 'unpaid';
  f.session.status = 'expired';
  f.intent.status = 'processing';
  expect(await inspect()).toMatchObject({ state: 'unknown' });
});
it.each(['amount', 'currency', 'reference', 'unexpanded'] as const)(
  'refuses inconsistent settled %s evidence',
  async (reason) => {
    if (reason === 'amount') f.intent.amount_received = 899;
    if (reason === 'currency') f.intent.currency = 'eur';
    if (reason === 'reference') f.charge.payment_intent = 'pi_other';
    if (reason === 'unexpanded') f.session.payment_intent = 'pi_test';
    await expect(inspect()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
  }
);
it('recovers only the original full paid subscription term and invoice identity', async () => {
  recurring();
  expect(await inspect()).toMatchObject({
    state: 'accepted',
    event: {
      type: 'subscription.activated',
      checkoutPaymentStatus: 'accepted',
      providerSubscriptionId: 'sub_test',
      providerCustomerId: 'cus_test',
      planId: 'pro',
      interval: 'monthly',
      paymentReceipt: {
        reference: 'in_test',
        amountCents: 900,
        currency: 'usd',
      },
      paymentAmounts: { reference: 'in_test', taxCents: 90, shippingCents: 0 },
      periodStart: new Date(1793491200000),
      periodEnd: new Date(1796083200000),
    },
  });
  expect(sdk.invoicePayments.list).toHaveBeenCalledWith({
    invoice: 'in_test',
    status: 'paid',
    limit: 2,
  });
});
it.each(['credit', 'tax-mismatch', 'uncaptured'] as const)(
  'withholds accounting for %s while preserving independently verified activation',
  async (scenario) => {
    recurring();
    if (scenario === 'credit') f.invoice.starting_balance = -100;
    if (scenario === 'tax-mismatch') f.invoice.total_excluding_tax = 800;
    if (scenario === 'uncaptured') f.charge.captured = false;
    const result = await inspect();
    expect(result).toMatchObject({
      state: 'accepted',
      event: { paymentReceipt: { reference: 'in_test' } },
    });
    expect(result.event?.paymentAmounts).toBeUndefined();
  }
);
it.each([
  'later-term',
  'proration',
  'foreign-invoice',
  'multiple-payments',
  'refunded',
  'disputed',
] as const)('leaves %s subscription evidence unresolved', async (reason) => {
  recurring();
  const item = f.subscription.items.data[0],
    line = f.invoice.lines.data[0];
  if (!item || !line) throw new Error('Missing fixture');
  if (reason === 'later-term') item.current_period_start += 86400;
  if (reason === 'proration')
    line.parent.subscription_item_details.proration = true;
  if (reason === 'foreign-invoice') f.invoice.customer = 'cus_other';
  if (reason === 'multiple-payments')
    f.payments.data.push({
      ...f.payments.data[0],
      id: 'inpay_other',
      invoice: 'in_test',
      amount_paid: 900,
      currency: 'usd',
      payment: { type: 'payment_intent', payment_intent: 'pi_test' },
    });
  if (reason === 'refunded') f.charge.amount_refunded = 900;
  if (reason === 'disputed') f.charge.disputed = true;
  expect(await inspect()).toMatchObject({ state: 'unknown' });
});
it('refuses a payment intent belonging to another subscription customer', async () => {
  recurring();
  f.intent.customer = 'cus_other';
  await expect(inspect()).rejects.toThrow(
    'charge require financial reconciliation'
  );
});
it('keeps a verified trial separate from accepted money', async () => {
  recurring();
  f.session.payment_status = 'no_payment_required';
  f.subscription.status = 'trialing';
  const result = await inspect();
  expect(result).toMatchObject({
    state: 'trial',
    event: { type: 'subscription.activated', status: 'trialing' },
  });
  expect(result.event?.checkoutPaymentStatus).toBeUndefined();
  expect(result.event?.paymentReceipt).toBeUndefined();
  expect(sdk.invoicePayments.list).not.toHaveBeenCalled();
});
it('does not infer a paid plan from an active no-payment-required checkout', async () => {
  recurring();
  f.session.payment_status = 'no_payment_required';
  expect(await inspect()).toMatchObject({ state: 'unknown' });
});
it('refuses non-session identifiers before SDK access', async () => {
  await expect(
    inspectStripeCheckout(sdk as unknown as Stripe, {
      providerReference: 'pi_wrong',
    })
  ).rejects.toThrow('checkout session reference');
  expect(sdk.checkout.sessions.retrieve).not.toHaveBeenCalled();
});

it.each(['quantity', 'recurrence', 'term'])(
  'refuses inconsistent %s before recovering checkout',
  async (reason) => {
    recurring();
    const item = f.subscription.items.data[0];
    if (!item) throw Error('Missing fixture');
    if (reason === 'quantity') item.quantity = 2;
    if (reason === 'recurrence') item.price.recurring.interval_count = 3;
    if (reason === 'term') item.current_period_end = item.current_period_start;
    await expect(inspect()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(sdk.invoices.retrieve).not.toHaveBeenCalled();
  }
);

it('carries the observed row revision for subscription recovery only', async () => {
  await inspect();
  expect(revision).not.toHaveBeenCalled();
  recurring();
  revision.mockResolvedValueOnce('e'.repeat(64));
  expect(await inspect()).toMatchObject({
    state: 'accepted',
    event: { subscriptionRevision: 'e'.repeat(64) },
  });
  expect(revision).toHaveBeenCalledExactlyOnceWith('stripe', 'sub_test');
  expect(revision).toHaveBeenCalledBefore(sdk.subscriptions.retrieve);
  sdk.subscriptions.retrieve.mockClear();
  revision.mockResolvedValueOnce('bad');
  await expect(inspect()).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  expect(sdk.subscriptions.retrieve).not.toHaveBeenCalled();
});
