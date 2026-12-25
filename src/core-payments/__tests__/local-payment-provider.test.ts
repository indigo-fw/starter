import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { PaymentPlanInfo } from '@/core-payments/deps';
import type {
  CreateTransactionParams,
  TransactionRow,
} from '@/core-payments/lib/transaction-service';
import { LocalPaymentProvider } from '@/core-payments/testing/local-payment-provider';
import { DiscountType, TransactionStatus } from '@/core-payments/types/payment';

const state = vi.hoisted(() => ({
  row: null as TransactionRow | null,
  plan: null as PaymentPlanInfo | null,
  actions: [] as string[],
  database: 'indigo_test_local_provider',
  now: Date.parse('2026-01-31T12:00:00.000Z'),
  lostRace: false,
}));
vi.mock('@/server/db', () => ({
  db: {
    execute: async () => {
      state.actions.push('storage');
      return [{ name: state.database }];
    },
  },
}));
vi.mock('@/core-payments/deps', () => ({
  getPaymentsDeps: () => ({
    getPlan: (id: string) => (state.plan?.id === id ? state.plan : undefined),
  }),
}));
vi.mock('@/core-payments/lib/transaction-service', () => ({
  createTransaction: async (params: CreateTransactionParams) => {
    state.actions.push('create');
    const id = crypto.randomUUID();
    state.row = {
      id,
      organizationId: params.organizationId,
      providerId: params.providerId,
      providerTxId: null,
      amountCents: params.amountCents,
      currency: params.currency ?? 'usd',
      status: 'pending',
      planId: params.planId ?? null,
      interval: params.interval ?? null,
      discountCodeId: null,
      discountAmountCents: 0,
      rawRequest: params.metadata,
      rawResponse: null,
      createdAt: new Date(state.now),
      updatedAt: new Date(state.now),
    };
    return id;
  },
  getTransaction: async (id: string) => {
    state.actions.push('read');
    return state.row?.id === id ? state.row : null;
  },
  updateTransactionStatus: async (_id: string, status: TransactionStatus) => {
    state.actions.push('settle');
    if (!state.row) return false;
    if (state.lostRace) {
      state.row.status = 'voided';
      return false;
    }
    state.row.status = status;
    return true;
  },
}));

const organizationId = 'ef352539-7311-4374-90f0-979240138938';
function provider(allowFixedFirstCharges = false) {
  return new LocalPaymentProvider({
    allowFixedFirstCharges,
    merchantOrigin: 'http://127.0.0.1:49999',
    signingSecret: 'ab'.repeat(32),
    now: () => new Date(state.now),
    periodEnd: (start) => new Date(start.getTime() + 30 * 86400000),
  });
}
const checkout = () => ({
  organizationId,
  planId: 'pro',
  interval: 'monthly' as const,
  originalPriceCents: 1500,
  successUrl: 'http://localhost:3000/account/billing?success=true',
  cancelUrl: 'http://localhost:3000/account/billing?canceled=true',
  metadata: { userId: crypto.randomUUID() },
});

beforeEach(() => {
  vi.stubEnv(
    'DATABASE_URL',
    'postgres://postgres@127.0.0.1/indigo_test_local_provider'
  );
  vi.stubEnv('MOCK_AI', 'true');
  vi.stubEnv('EMAIL_DRY_RUN', '1');
  vi.stubEnv('STRIPE_SECRET_KEY', '');
  vi.stubEnv('NOWPAYMENTS_API_KEY', '');
  vi.stubEnv('NOWPAYMENTS_TEST_API_KEY', '');
  vi.stubEnv('INOVIO_TEST_USERNAME', '');
  state.row = null;
  state.database = 'indigo_test_local_provider';
  state.actions = [];
  state.lostRace = false;
  state.now = Date.parse('2026-01-31T12:00:00.000Z');
  state.plan = {
    id: 'pro',
    name: 'Synthetic plan',
    priceMonthly: 1500,
    priceYearly: 15000,
    providerPrices: {},
  };
});
afterEach(() => vi.unstubAllEnvs());

it.each([
  ['DATABASE_URL', 'postgres://postgres@127.0.0.1/production'],
  [
    'DATABASE_URL',
    'postgres://postgres@example.com/indigo_test_local_provider',
  ],
  ['MOCK_AI', 'false'],
  ['EMAIL_DRY_RUN', '0'],
  ['STRIPE_SECRET_KEY', 'synthetic-key-must-disable-fixture'],
  ['NOWPAYMENTS_API_KEY', 'synthetic-key-must-disable-fixture'],
  ['NOWPAYMENTS_TEST_API_KEY', 'synthetic-key-must-disable-fixture'],
  ['INOVIO_TEST_USERNAME', 'synthetic-key-must-disable-fixture'],
])(
  'refuses unsafe fixture environment %s=%s before database access',
  (key, value) => {
    vi.stubEnv(key, value);
    expect(provider).toThrow();
    expect(state.actions).toEqual([]);
  }
);

it('checks actual connection identity before creating any transaction', async () => {
  state.database = 'production';
  await expect(provider().createCheckout(checkout())).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  expect(state.actions).toEqual(['storage']);
});
it('records a pending quote and validates a signed callback after a provider restart without repricing it', async () => {
  const first = provider(),
    result = await first.createCheckout(checkout());
  expect(state.row?.status).toBe(TransactionStatus.PENDING);
  expect(state.row?.amountCents).toBe(1500);
  if (state.plan) state.plan.priceMonthly = 3000;
  const event = await provider().handleWebhook(
    first.webhook(result.transactionId)
  );
  expect(event).toMatchObject({
    type: 'subscription.activated',
    organizationId,
    planId: 'pro',
    providerData: { amountCents: 1500 },
  });
  expect(state.row?.status).toBe(TransactionStatus.SUCCESSFUL);
  await provider().handleWebhook(first.webhook(result.transactionId));
  expect(state.actions.filter((action) => action === 'settle')).toHaveLength(1);
});
it('rejects a modified webhook before any database read or settlement', async () => {
  const local = provider(),
    request = local.webhook(crypto.randomUUID()),
    body = await request.text();
  state.actions = [];
  await expect(
    local.handleWebhook(
      new Request(request.url, {
        method: 'POST',
        headers: request.headers,
        body: body.replace('"version":1', '"version":2'),
      })
    )
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(state.actions).toEqual([]);
});
it('rejects stale and oversized callbacks without database access', async () => {
  const local = provider(),
    request = local.webhook(crypto.randomUUID());
  state.now += 300001;
  await expect(local.handleWebhook(request)).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
  await expect(
    local.handleWebhook(
      new Request('http://localhost/webhook', {
        method: 'POST',
        body: 'x'.repeat(8193),
      })
    )
  ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
  expect(state.actions).toEqual([]);
});
it('refuses a changed persisted quote instead of fulfilling it', async () => {
  const local = provider(),
    checkoutResult = await local.createCheckout(checkout());
  if (!state.row) throw new Error('Missing synthetic payment');
  state.row.amountCents++;
  await expect(
    local.handleWebhook(local.webhook(checkoutResult.transactionId))
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(state.actions).not.toContain('settle');
});
it('does not resurrect a payment that lost its pending-state race', async () => {
  const local = provider(),
    checkoutResult = await local.createCheckout(checkout());
  state.lostRace = true;
  await expect(
    local.handleWebhook(local.webhook(checkoutResult.transactionId))
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(state.row?.status).toBe(TransactionStatus.VOIDED);
});
it('rejects external redirects and client price changes before creating a payment', async () => {
  await expect(
    provider().createCheckout({
      ...checkout(),
      successUrl: 'https://example.com/',
    })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await expect(
    provider().createCheckout({ ...checkout(), originalPriceCents: 1 })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(state.actions).not.toContain('create');
});

const fixed = () => ({
  ...checkout(),
  originalPriceCents: 1500,
  finalPriceCents: 900,
  discount: { type: DiscountType.FIXED_PRICE, value: 900 },
  metadata: {
    userId: crypto.randomUUID(),
    billingCheckoutId: crypto.randomUUID(),
    discountUsageId: crypto.randomUUID(),
    discountCodeId: crypto.randomUUID(),
    exactFirstCharge: 'true',
  },
});
it('supports explicitly enabled exact first charges and replays the same paid receipt after a restart', async () => {
  const input = fixed();
  await expect(provider().createCheckout(input)).rejects.toMatchObject({
    code: 'NOT_IMPLEMENTED',
  });
  const { transactionId } = await provider(true).createCheckout(input);
  expect(state.row?.amountCents).toBe(900);
  const callback = () =>
    provider(true).handleWebhook(provider(true).webhook(transactionId));
  const event = await callback();
  expect(event.paymentReceipt).toMatchObject({
    amountCents: 900,
    currency: 'usd',
    reference: 'local-test:' + transactionId,
    paidAt: new Date(state.now),
  });
  state.now += 5000;
  expect((await callback()).paymentReceipt).toEqual(event.paymentReceipt);
  expect(state.actions.filter((action) => action === 'settle')).toHaveLength(1);
});
it('rejects unbound or changed fixed prices before creating a test payment', async () => {
  const value = fixed();
  for (const patch of [
    { metadata: { ...value.metadata, exactFirstCharge: 'false' } },
    { metadata: { ...value.metadata, discountUsageId: '' } },
    { metadata: { ...value.metadata, userId: '' } },
    { metadata: { ...value.metadata, discountCodeId: '' } },
    { metadata: { ...value.metadata, billingCheckoutId: '' } },
    { originalPriceCents: 900 },
    { finalPriceCents: 899 },
    { discount: { type: DiscountType.PERCENTAGE, value: 50 } },
    { discount: undefined },
    { discount: { type: DiscountType.FIXED_PRICE, value: 900, trialDays: 1 } },
    {
      discount: { type: DiscountType.FIXED_PRICE, value: 0 },
      finalPriceCents: 0,
    },
    {
      discount: { type: DiscountType.FIXED_PRICE, value: 1600 },
      finalPriceCents: 1600,
    },
  ]) {
    await expect(
      provider(true).createCheckout({ ...value, ...patch })
    ).rejects.toThrow();
  }
  expect(state.actions).not.toContain('create');
});

it.each(['failed', 'refunded'] as const)(
  'never simulates an approved subscription from a %s payment event',
  async (outcome) => {
    const merchant = provider(),
      entry = await merchant.createCheckout(checkout());
    await expect(
      merchant.handleWebhook(
        merchant.webhook(entry.transactionId, crypto.randomUUID(), outcome)
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(state.row?.status).toBe(TransactionStatus.PENDING);
    expect(state.actions).not.toContain('settle');
  }
);
