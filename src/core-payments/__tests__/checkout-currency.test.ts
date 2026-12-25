import { StripeProvider } from '../providers/stripe-provider';
import { DiscountType } from '../types/payment';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { checkoutCurrency, paymentCurrency } from '@/core/lib/payment-currency';

const m = vi.hoisted(() => ({
  plan: {
    id: 'premium-eur',
    name: 'Premium',
    currency: 'EUR',
    priceMonthly: 1999,
    priceQuarterly: 3999,
    priceYearly: 6999,
    providerPrices: {},
    trialDays: undefined as number | undefined,
  },
  price: vi.fn(),
  mapping: vi.fn(),
  customer: vi.fn(),
  session: vi.fn(),
  coupon: vi.fn(),
  transaction: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock('../deps', () => ({
  getPaymentsDeps: () => ({
    getPlan: () => m.plan,
    getProviderPriceId: m.mapping,
  }),
}));
vi.mock('../lib/stripe', () => ({
  getStripe: () => null,
  getOrCreateStripeCustomer: m.customer,
  requireStripe: () => ({
    prices: { retrieve: m.price },
    checkout: { sessions: { create: m.session } },
    coupons: { create: m.coupon },
  }),
}));
vi.mock('../lib/transaction-service', () => ({
  createTransaction: m.transaction,
  updateTransactionProvider: vi.fn(),
  updateTransactionStatus: vi.fn(),
  getNowPaymentsApiBase: () => 'https://provider.example.test',
}));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: vi.fn() }),
}));
const checkout = {
  organizationId: 'org-synthetic',
  planId: 'premium-eur',
  interval: 'monthly' as const,
  successUrl: 'https://app.example.test/success',
  cancelUrl: 'https://app.example.test/cancel',
};
beforeEach(() => {
  vi.clearAllMocks();
  m.plan.currency = 'EUR';
  m.plan.trialDays = undefined;
  m.mapping.mockReturnValue('price_configured');
  m.price.mockResolvedValue({
    id: 'price_configured',
    currency: 'eur',
    unit_amount: 1999,
    active: true,
    recurring: { interval: 'month', interval_count: 1 },
  });
  m.customer.mockResolvedValue('cus_synthetic');
  m.session.mockResolvedValue({ url: 'https://checkout.example.test/fixture' });
  m.coupon.mockResolvedValue({ id: 'coupon_fixture' });
  m.transaction.mockResolvedValue('tx_fixture');
  m.fetch.mockResolvedValue({
    ok: true,
    json: async () => ({
      id: 123,
      invoice_url: 'https://invoice.example.test/fixture',
    }),
  });
  vi.stubGlobal('fetch', m.fetch);
  vi.stubEnv('NOWPAYMENTS_TEST_API_KEY', 'synthetic');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
it('defaults old configurations to USD and normalizes currency codes', () => {
  expect(paymentCurrency(undefined)).toBe('usd');
  expect(checkoutCurrency('EUR', 'eur')).toBe('eur');
});
it.each(['', ' EU', 'EURO', 'eur ', '123'])(
  'rejects malformed currency %s',
  (value) => {
    expect(() => paymentCurrency(value)).toThrow();
  }
);
it('rejects a request reinterpreting a configured price in another currency', async () => {
  await expect(
    new StripeProvider().createCheckout({ ...checkout, currency: 'usd' })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(m.price).not.toHaveBeenCalled();
  expect(m.customer).not.toHaveBeenCalled();
  expect(m.session).not.toHaveBeenCalled();
});
it('uses a fixed EUR discount for the first charge on the configured recurring price', async () => {
  await new StripeProvider().createCheckout({
    ...checkout,
    originalPriceCents: 1999,
    discount: { type: DiscountType.FIXED_PRICE, value: 999 },
  });
  expect(m.coupon).toHaveBeenCalledWith({
    amount_off: 1000,
    currency: 'eur',
    duration: 'once',
  });
  expect(m.session).toHaveBeenCalledWith(
    expect.objectContaining({
      line_items: [{ price: 'price_configured', quantity: 1 }],
      discounts: [{ coupon: 'coupon_fixture' }],
    })
  );
});
it('verifies a recurring price without creating anything, then dispatches against the same quote', async () => {
  const provider = new StripeProvider();
  const create = await provider.prepareSubscriptionCheckout({
    ...checkout,
    originalPriceCents: 1999,
  });
  expect(m.price).toHaveBeenCalledExactlyOnceWith('price_configured');
  expect(m.customer).not.toHaveBeenCalled();
  expect(m.coupon).not.toHaveBeenCalled();
  expect(m.session).not.toHaveBeenCalled();
  await create({
    ...checkout,
    discount: { type: DiscountType.FIXED_PRICE, value: 999 },
  });
  expect(m.price).toHaveBeenCalledTimes(1);
  expect(m.customer).toHaveBeenCalledExactlyOnceWith(checkout.organizationId);
  expect(m.coupon).toHaveBeenCalledExactlyOnceWith({
    amount_off: 1000,
    currency: 'eur',
    duration: 'once',
  });
  expect(m.session).toHaveBeenCalledTimes(1);
});
it('copies only the tracked checkout UUID to Stripe subscription metadata', async () => {
  const billingCheckoutId = crypto.randomUUID();
  const provider = new StripeProvider();
  await provider.createCheckout({
    ...checkout,
    metadata: { billingCheckoutId, userId: 'fixture-owner' },
  });
  expect(
    m.session.mock.calls.at(-1)?.[0]?.subscription_data?.metadata
  ).toBeUndefined();
  await provider.createCheckout({
    ...checkout,
    metadata: {
      billingCheckoutId,
      userId: 'fixture-owner',
      linkOriginalCheckoutPayment: 'true',
    },
  });
  expect(m.session).toHaveBeenLastCalledWith(
    expect.objectContaining({
      subscription_data: expect.objectContaining({
        metadata: { billingCheckoutId },
      }),
    })
  );
});
it('refuses a missing Stripe mapping or a stale local amount before the processor read', async () => {
  const provider = new StripeProvider();
  m.mapping.mockReturnValueOnce(null);
  await expect(provider.prepareSubscriptionCheckout(checkout)).rejects.toThrow(
    'Stripe membership price is not configured'
  );
  await expect(
    provider.prepareSubscriptionCheckout({
      ...checkout,
      originalPriceCents: 1998,
    })
  ).rejects.toThrow('Membership price changed');
  expect(m.price).not.toHaveBeenCalled();
  expect(m.session).not.toHaveBeenCalled();
});
it('uses the configured recurring price without a coupon when the offer matches that price', async () => {
  await new StripeProvider().createCheckout({
    ...checkout,
    originalPriceCents: 1999,
    discount: { type: DiscountType.FIXED_PRICE, value: 1999 },
  });
  expect(m.coupon).not.toHaveBeenCalled();
  expect(m.session).toHaveBeenCalledWith(
    expect.objectContaining({
      line_items: [{ price: 'price_configured', quantity: 1 }],
    })
  );
  expect(m.session.mock.calls[0]?.[0]).not.toHaveProperty('discounts');
});
it('keeps ordinary default trials and charges a quoted first charge immediately', async () => {
  m.plan.trialDays = 7;
  const provider = new StripeProvider();
  await provider.createCheckout(checkout);
  expect(m.session.mock.calls[0]?.[0]).toHaveProperty(
    'subscription_data.trial_period_days',
    7
  );
  await provider.createCheckout({
    ...checkout,
    originalPriceCents: 1999,
    discount: { type: DiscountType.FIXED_PRICE, value: 999 },
    metadata: { exactFirstCharge: 'true', billingCheckoutId: 'fixture' },
  });
  expect(m.session.mock.calls[1]?.[0]).not.toHaveProperty(
    'subscription_data.trial_period_days'
  );
});
it('uses the configured currency for reduced-price trial coupons', async () => {
  await new StripeProvider().createCheckout({
    ...checkout,
    originalPriceCents: 1999,
    discount: { type: DiscountType.TRIAL, trialPriceCents: 99, trialDays: 3 },
  });
  expect(m.coupon).toHaveBeenCalledWith(
    expect.objectContaining({ amount_off: 1900, currency: 'eur' })
  );
});
it.each([
  { id: 'price_other' },
  { currency: 'usd' },
  { unit_amount: 2999 },
  { active: false },
  { recurring: { interval: 'year', interval_count: 1 } },
])(
  'rejects a provider price inconsistent with the configured offer: %o',
  async (mismatch) => {
    m.price.mockResolvedValue({
      id: 'price_configured',
      currency: 'eur',
      unit_amount: 1999,
      active: true,
      recurring: { interval: 'month', interval_count: 1 },
      ...mismatch,
    });
    await expect(
      new StripeProvider().createCheckout(checkout)
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(m.customer).not.toHaveBeenCalled();
    expect(m.coupon).not.toHaveBeenCalled();
    expect(m.session).not.toHaveBeenCalled();
  }
);
it('uses EUR for a one-time pack price', async () => {
  await new StripeProvider().createCheckout({
    mode: 'payment',
    currency: 'EUR',
    finalPriceCents: 1499,
    productName: '1000 tokens',
    successUrl: checkout.successUrl,
    cancelUrl: checkout.cancelUrl,
  });
  expect(m.session).toHaveBeenCalledWith(
    expect.objectContaining({
      line_items: [
        expect.objectContaining({
          price_data: expect.objectContaining({
            currency: 'eur',
            unit_amount: 1499,
          }),
        }),
      ],
    })
  );
});
it.each(['JPY', 'KWD'])(
  'rejects unsupported minor-unit scaling for %s',
  (currency) => {
    expect(() => paymentCurrency(currency)).toThrow('two decimal minor units');
  }
);
