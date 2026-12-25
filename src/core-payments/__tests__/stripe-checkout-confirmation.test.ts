import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { StripeProvider } from '@/core-payments/providers/stripe-provider';

const state = vi.hoisted(() => ({
  event: {} as Record<string, unknown>,
  retrieve: vi.fn(),
  revision: vi.fn(async () => null),
}));
vi.mock('@/core-payments/lib/stripe', () => ({
  getStripe: () => ({}),
  getOrCreateStripeCustomer: vi.fn(),
  requireStripe: () => ({
    webhooks: { constructEvent: () => state.event },
    subscriptions: { retrieve: state.retrieve },
  }),
}));
vi.mock('@/core-payments/deps', () => ({
  getPaymentsDeps: () => ({
    readSubscriptionRevision: state.revision,
    getPlanByProviderPriceId: (_provider: string, price: string) =>
      price === 'synthetic-price'
        ? {
            id: 'paid',
            providerPrices: { stripe: { monthly: 'synthetic-price' } },
          }
        : undefined,
  }),
}));
const metadata = {
  orgId: crypto.randomUUID(),
  planId: 'paid',
  userId: crypto.randomUUID(),
  billingCheckoutId: crypto.randomUUID(),
};
beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local');
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'synthetic-only');
  state.revision.mockClear();
  state.retrieve.mockReset().mockResolvedValue({
    id: 'synthetic-sub',
    customer: 'synthetic-customer',
    livemode: false,
    status: 'active',
    items: {
      has_more: false,
      data: [
        {
          quantity: 1,
          price: {
            id: 'synthetic-price',
            recurring: { interval: 'month', interval_count: 1 },
          },
          current_period_start: 1793491200,
          current_period_end: 1796083200,
        },
      ],
    },
  });
});
afterEach(() => vi.unstubAllEnvs());
async function event(type: string, paymentStatus: string) {
  state.event = {
    id: 'synthetic-event',
    livemode: false,
    type,
    data: {
      object: {
        metadata,
        id: 'cs_sub',
        subscription: 'synthetic-sub',
        customer: 'synthetic-customer',
        payment_status: paymentStatus,
      },
    },
  };
  return new StripeProvider().handleWebhook(
    new Request('http://localhost/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 'synthetic-signature' },
      body: '{}',
    })
  );
}
it.each([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
])('records accepted payment only for a paid verified %s', async (type) => {
  expect(await event(type, 'paid')).toMatchObject({
    type: 'subscription.activated',
    providerCheckoutReference: 'cs_sub',
    subscriptionRevision: null,
    checkoutPaymentStatus: 'accepted',
    organizationId: metadata.orgId,
    planId: 'paid',
    providerData: { ...metadata },
  });
});
it('does not activate unpaid completion or turn it into a token-pack credit event', async () => {
  expect(await event('checkout.session.completed', 'unpaid')).toMatchObject({
    type: 'subscription.updated',
  });
  expect(state.retrieve).not.toHaveBeenCalled();
  expect(state.revision).not.toHaveBeenCalled();
});
it('does not describe a no-payment-required trial as accepted money', async () => {
  const result = await event(
    'checkout.session.completed',
    'no_payment_required'
  );
  expect(result.type).toBe('subscription.activated');
  expect(result.subscriptionRevision).toBeNull();
  expect(state.revision).toHaveBeenCalledExactlyOnceWith(
    'stripe',
    'synthetic-sub'
  );
  expect(result.checkoutPaymentStatus).toBeUndefined();
});
it.each(['checkout.session.expired', 'checkout.session.async_payment_failed'])(
  'binds verified %s failure to the owned checkout metadata',
  async (type) => {
    expect(await event(type, 'unpaid')).toMatchObject({
      type: 'payment.failed',
      checkoutPaymentStatus: 'failed',
      organizationId: metadata.orgId,
      planId: 'paid',
      providerData: { metadata },
    });
  }
);

async function oneTime(
  type: string,
  object: Record<string, unknown>,
  id = crypto.randomUUID()
) {
  state.event = {
    id,
    type,
    livemode: false,
    created: 1793491200,
    data: { object },
  };
  return new StripeProvider().handleWebhook(
    new Request('http://localhost/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 'synthetic-signature' },
      body: '{}',
    })
  );
}
const packMetadata = {
  type: 'token_pack',
  orgId: metadata.orgId,
  userId: metadata.userId,
  packId: 'small',
  billingCheckoutId: metadata.billingCheckoutId,
};
it('uses one stable payment intent for completion and a different successful delivery event', async () => {
  const object = {
    id: 'cs_pack',
    metadata: packMetadata,
    payment_status: 'paid',
    mode: 'payment',
    payment_intent: 'pi_pack',
    amount_total: 900,
    currency: 'usd',
    total_details: { amount_tax: 90, amount_shipping: 55 },
    shipping_cost: { amount_subtotal: 50, amount_total: 55, amount_tax: 5 },
  };
  const completed = await oneTime('checkout.session.completed', object),
    succeeded = await oneTime(
      'checkout.session.async_payment_succeeded',
      object
    );
  expect(completed).toMatchObject({
    providerCheckoutReference: 'cs_pack',
    type: 'payment.completed',
    checkoutPaymentStatus: 'accepted',
    paymentReceipt: {
      reference: 'pi_pack',
      amountCents: 900,
      currency: 'usd',
      paidAt: new Date(1793491200000),
    },
    paymentAmounts: {
      reference: 'pi_pack',
      amountCents: 900,
      currency: 'usd',
      taxCents: 90,
      shippingCents: 50,
    },
    providerData: { metadata: packMetadata },
  });
  expect(succeeded.paymentReceipt).toEqual(completed.paymentReceipt);
  expect(succeeded.paymentAmounts).toEqual(completed.paymentAmounts);
  expect(succeeded.providerData?._eventId).not.toBe(
    completed.providerData?._eventId
  );
});
it('preserves paid completion when checkout accounting is missing or contradictory', async () => {
  const event = await oneTime('checkout.session.completed', {
    metadata: packMetadata,
    mode: 'payment',
    payment_status: 'paid',
    payment_intent: 'pi_pack',
    amount_total: 900,
    currency: 'usd',
    total_details: { amount_tax: 90, amount_shipping: 50 },
  });
  expect(event).toMatchObject({
    checkoutPaymentStatus: 'accepted',
    paymentReceipt: { amountCents: 900 },
  });
  expect(event.paymentAmounts).toBeUndefined();
});
it('does not turn an unpaid one-time completion into payment evidence', async () => {
  const result = await oneTime('checkout.session.completed', {
    metadata: packMetadata,
    payment_status: 'unpaid',
    mode: 'payment',
  });
  expect(result.paymentReceipt).toBeUndefined();
  expect(result.checkoutPaymentStatus).toBeUndefined();
});
it.each([{ payment_intent: null }, { amount_total: 0 }, { currency: null }])(
  'refuses paid one-time completion without stable complete evidence %j',
  async (override) => {
    await expect(
      oneTime('checkout.session.completed', {
        metadata: packMetadata,
        payment_status: 'paid',
        mode: 'payment',
        payment_intent: 'pi_pack',
        amount_total: 900,
        currency: 'usd',
        ...override,
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  }
);
it('binds a full charge refund to the original intent and original paid amount', async () => {
  expect(
    await oneTime('charge.refunded', {
      metadata: packMetadata,
      payment_intent: { id: 'pi_pack' },
      id: 'ch_pack',
      livemode: false,
      amount: 900,
      amount_refunded: 900,
      amount_captured: 900,
      disputed: false,
      refunded: true,
      paid: true,
      status: 'succeeded',
      currency: 'usd',
      created: 1793491200,
    })
  ).toMatchObject({
    type: 'payment.refunded',
    checkoutPaymentStatus: 'refunded',
    paymentReceipt: { reference: 'pi_pack', amountCents: 900, currency: 'usd' },
    providerData: { metadata: packMetadata },
  });
});
it('does not route a partial refund as a full pack reversal', async () => {
  const result = await oneTime('charge.refunded', {
    metadata: packMetadata,
    payment_intent: 'pi_pack',
    amount: 900,
    amount_refunded: 100,
    id: 'ch_current',
    currency: 'usd',
    created: 1793491200,
  });
  expect(result.providerData?.metadata).toBeUndefined();
  expect(result.type).toBe('payment.review');
  expect(result.reviewNotice).toMatchObject({
    kind: 'charge.refunded',
    charge: 'ch_current',
    payment: 'pi_pack',
    amount: 100,
    original: 900,
    currency: 'USD',
  });
  expect(result.paymentReceipt).toBeUndefined();
  expect(result.checkoutPaymentStatus).toBeUndefined();
});

it.each([
  'created',
  'updated',
  'funds_withdrawn',
  'funds_reinstated',
  'closed',
])(
  'strips sensitive dispute data and routes %s for staff review only',
  async (phase) => {
    const event = await oneTime('charge.dispute.' + phase, {
      id: 'dp_one',
      charge: { id: 'ch_current' },
      payment_intent: { id: 'pi_current' },
      amount: 800,
      currency: 'eur',
      metadata: packMetadata,
      status: 'under_review',
      reason: 'private',
      evidence: { customer_name: 'private' },
    });
    expect(event).toMatchObject({
      type: 'payment.review',
      reviewNotice: {
        dispute: 'dp_one',
        status: 'under_review',
        payment: 'pi_current',
        charge: 'ch_current',
        amount: 800,
        currency: 'EUR',
        environment: 'test',
        accountScope: 'platform',
      },
    });
    expect(JSON.stringify(event)).not.toContain('private');
    expect(JSON.stringify(event)).not.toContain(packMetadata.userId);
    expect(event.providerData?.metadata).toBeUndefined();
    expect(event.paymentReceipt).toBeUndefined();
  }
);
it.each([
  { disputed: true },
  { amount_captured: 899 },
  { paid: false },
  { status: 'failed' },
  { metadata: {} },
  { payment_intent: null },
  { refunded: false },
])(
  'holds a full refund without unambiguous reversal evidence %j',
  async (override) => {
    const event = await oneTime('charge.refunded', {
      id: 'ch_current',
      livemode: false,
      payment_intent: 'pi_pack',
      metadata: packMetadata,
      amount: 900,
      amount_refunded: 900,
      amount_captured: 900,
      refunded: true,
      disputed: false,
      paid: true,
      status: 'succeeded',
      currency: 'usd',
      created: 1793491200,
      ...override,
    });
    expect(event.type).toBe('payment.review');
    expect(event.reviewNotice).toMatchObject({ amount: 900, original: 900 });
    expect(event.checkoutPaymentStatus).toBeUndefined();
  }
);
it.each([0, 901, 1.1, -1])(
  'rejects invalid refund totals %j',
  async (amount_refunded) => {
    await expect(
      oneTime('charge.refunded', {
        id: 'ch_current',
        payment_intent: 'pi_pack',
        amount: 900,
        amount_refunded,
        currency: 'usd',
        created: 1793491200,
      })
    ).rejects.toThrow();
  }
);

it('rejects activation for another customer even on paid completion', async () => {
  state.retrieve.mockResolvedValueOnce({
    id: 'synthetic-sub',
    livemode: false,
    customer: 'someone-else',
  });
  await expect(
    event('checkout.session.completed', 'paid')
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});
