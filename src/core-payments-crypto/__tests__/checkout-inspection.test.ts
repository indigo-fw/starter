import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { NowPaymentsProvider } from '@/core-payments-crypto/providers/nowpayments-provider';
import type { TransactionRow } from '@/core-payments/lib/transaction-service';

const state = vi.hoisted(() => ({
  row: null as TransactionRow | null,
  updates: vi.fn(),
}));
vi.mock('@/core-payments/lib/transaction-service', () => ({
  getTransaction: async () => (state.row ? { ...state.row } : null),
  getNowPaymentsApiBase: () => 'https://api.nowpayments.io',
  updateTransactionStatus: async (
    _id: string,
    status: string,
    raw: Record<string, unknown>,
    allowed: string[]
  ) => {
    if (!state.row || !allowed.includes(state.row.status)) return false;
    state.row.status = status;
    state.row.rawResponse = raw;
    state.row.updatedAt = new Date('2026-11-01T12:00:00Z');
    state.updates(status);
    return true;
  },
  createTransaction: vi.fn(),
  updateTransactionProvider: vi.fn(),
}));
vi.mock('@/core-payments/deps', () => ({
  getPaymentsDeps: () => ({ getPlan: () => undefined }),
}));
const paymentId = '12345',
  invoiceId = '98765',
  http = vi.fn();
let body: Record<string, unknown>;
beforeEach(() => {
  vi.stubEnv('NOWPAYMENTS_TEST_API_KEY', 'synthetic-only');
  vi.stubEnv('NOWPAYMENTS_TEST_IPN_SECRET', 'synthetic-only');
  vi.stubGlobal('fetch', http);
  vi.clearAllMocks();
  const id = crypto.randomUUID();
  state.row = {
    id,
    organizationId: crypto.randomUUID(),
    providerId: 'nowpayments',
    providerTxId: invoiceId,
    amountCents: 900,
    currency: 'usd',
    status: 'pending',
    planId: 'pro',
    interval: 'yearly',
    discountCodeId: null,
    discountAmountCents: 0,
    rawRequest: {
      billingCheckoutId: crypto.randomUUID(),
      userId: crypto.randomUUID(),
      test: true,
    },
    rawResponse: { payment_id: paymentId },
    createdAt: new Date('2026-10-01T12:00:00Z'),
    updatedAt: new Date('2026-10-01T12:00:00Z'),
  };
  body = {
    payment_id: paymentId,
    invoice_id: invoiceId,
    order_id: id,
    price_amount: '9.00',
    price_currency: 'usd',
    payment_status: 'finished',
  };
  http.mockImplementation(
    async () => new Response(JSON.stringify(body), { status: 200 })
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
function inspect(paymentReference?: string) {
  if (!state.row) throw new Error('Missing fixture');
  return new NowPaymentsProvider().inspectCheckout({
    providerReference: state.row.id,
    ...(paymentReference && { paymentReference }),
  });
}
it('observes a finished erased checkout without persisting the callback or disclosing identity', async () => {
  const row = state.row;
  if (!row) throw new Error('Missing fixture');
  const checkoutId = crypto.randomUUID();
  row.rawRequest = {
    billingCheckoutId: checkoutId,
    userId: 'private-owner',
    exactFirstCharge: 'true',
    discountUsageId: 'usage-fixture',
  };
  const provider = new NowPaymentsProvider();
  const request = { providerReference: row.id, expectedCheckoutId: checkoutId };
  expect(await provider.inspectErasedCheckout(request)).toEqual({
    state: 'accepted',
    providerReference: row.id,
    checkoutId,
    organizationId: row.organizationId,
    planId: 'pro',
    discountUsageId: 'usage-fixture',
    exactFirstCharge: true,
    interval: 'yearly',
    amountCents: 900,
    currency: 'usd',
    paymentReference: `nowpayments:${paymentId}`,
  });
  body.payment_status = 'expired';
  expect(await provider.inspectErasedCheckout(request)).toMatchObject({
    state: 'unknown',
  });
  expect(state.updates).not.toHaveBeenCalled();
  expect(row.status).toBe('pending');
});
it('uses the payment endpoint, exact owned quote and persisted successful settlement term', async () => {
  const first = await inspect();
  expect(first).toMatchObject({
    state: 'accepted',
    event: {
      type: 'subscription.activated',
      interval: 'yearly',
      paymentReceipt: {
        amountCents: 900,
        currency: 'usd',
        paidAt: new Date('2026-11-01T12:00:00Z'),
      },
      periodStart: new Date('2026-11-01T12:00:00Z'),
    },
  });
  expect(http.mock.calls[0]?.[0]).toBe(
    'https://api-sandbox.nowpayments.io/v1/payment/' + paymentId
  );
  expect((await inspect()).event?.periodEnd).toEqual(first.event?.periodEnd);
  expect(state.updates).toHaveBeenCalledTimes(1);
});
it('allows an operator payment ID when a callback never supplied it, while verifying order and invoice', async () => {
  if (!state.row) throw new Error('Missing fixture');
  state.row.rawResponse = { id: invoiceId };
  await expect(inspect()).rejects.toThrow('payment ID is required');
  expect(http).not.toHaveBeenCalled();
  expect(await inspect(paymentId)).toMatchObject({ state: 'accepted' });
});
it.each(['waiting', 'confirming', 'confirmed', 'sending', 'partially_paid'])(
  'keeps %s unresolved rather than activating or failing it',
  async (status) => {
    body.payment_status = status;
    expect(await inspect()).toMatchObject({ state: 'pending' });
    expect(state.updates).not.toHaveBeenCalled();
  }
);
it.each(['order', 'invoice', 'amount', 'currency', 'payment'] as const)(
  'rejects a mismatched %s before recording settlement',
  async (field) => {
    if (field === 'order') body.order_id = crypto.randomUUID();
    if (field === 'invoice') body.invoice_id = '999';
    if (field === 'amount') body.price_amount = '8.99';
    if (field === 'currency') body.price_currency = 'eur';
    if (field === 'payment') body.payment_id = '999';
    await expect(inspect()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(state.updates).not.toHaveBeenCalled();
  }
);
it.each([404, 401, 429, 503])(
  'keeps HTTP %i unknown without abandoning the local transaction',
  async (status) => {
    http.mockImplementationOnce(async () => new Response('{}', { status }));
    expect(await inspect()).toMatchObject({ state: 'unknown' });
    expect(state.updates).not.toHaveBeenCalled();
  }
);
it('keeps a network outage unknown', async () => {
  http.mockRejectedValueOnce(new TypeError('Synthetic outage'));
  expect(await inspect()).toMatchObject({ state: 'unknown' });
  expect(state.updates).not.toHaveBeenCalled();
});
it('fails only an explicitly expired unpaid processor payment', async () => {
  body.payment_status = 'expired';
  expect(await inspect()).toMatchObject({
    state: 'failed',
    event: { type: 'payment.failed', checkoutPaymentStatus: 'failed' },
  });
});
it('does not reinterpret a refunded subscription as another approval', async () => {
  body.payment_status = 'refunded';
  expect(await inspect()).toMatchObject({ state: 'unknown' });
  expect(state.updates).not.toHaveBeenCalled();
});
it('does not replace the settled payment identity with another payment', async () => {
  if (!state.row) throw new Error('Missing fixture');
  state.row.status = 'successful';
  await expect(inspect('999')).rejects.toThrow('different processor payment');
  expect(http).not.toHaveBeenCalled();
});

it('refuses a different target checkout before the processor is read or settlement is recorded', async () => {
  if (!state.row) throw new Error('Missing fixture');
  await expect(
    new NowPaymentsProvider().inspectCheckout({
      providerReference: state.row.id,
      expectedCheckoutId: crypto.randomUUID(),
    })
  ).rejects.toThrow('belongs to a different checkout');
  expect(http).not.toHaveBeenCalled();
  expect(state.updates).not.toHaveBeenCalled();
});
