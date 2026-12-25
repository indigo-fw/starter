import { NowPaymentsProvider } from '../providers/nowpayments-provider';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  transaction: vi.fn(),
  fetch: vi.fn(),
  update: vi.fn(),
  bind: vi.fn(),
}));
vi.mock('@/core-payments/deps', () => ({
  getPaymentsDeps: () => ({
    getPlan: () => ({
      id: 'eur',
      name: 'Premium',
      currency: 'EUR',
      priceYearly: 6999,
    }),
  }),
}));
vi.mock('@/core-payments/lib/transaction-service', () => ({
  createTransaction: m.transaction,
  updateTransactionProvider: m.bind,
  updateTransactionStatus: m.update,
  getNowPaymentsApiBase: () => 'https://provider.example.test',
}));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: vi.fn() }),
}));
const params = {
  organizationId: 'synthetic',
  planId: 'eur',
  interval: 'yearly' as const,
  successUrl: 'https://app.example.test/ok',
  cancelUrl: 'https://app.example.test/cancel',
};
beforeEach(() => {
  vi.clearAllMocks();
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
  vi.stubEnv('NOWPAYMENTS_TEST_IPN_SECRET', 'synthetic');
  vi.stubEnv('BETTER_AUTH_URL', 'https://app.example.test');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://old.example.test');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
it('records and invoices a crypto purchase in the same configured currency', async () => {
  await new NowPaymentsProvider().createCheckout({
    ...params,
    currency: 'eur',
  });
  expect(m.transaction).toHaveBeenCalledWith(
    expect.objectContaining({ currency: 'eur', amountCents: 6999 })
  );
  const request = m.fetch.mock.calls[0]?.[1] as { body: string };
  expect(JSON.parse(request.body)).toEqual(
    expect.objectContaining({
      price_currency: 'eur',
      price_amount: 69.99,
      ipn_callback_url: 'https://app.example.test/api/webhooks/nowpayments',
    })
  );
});
it('rejects a currency mismatch before recording or calling its provider', async () => {
  await expect(
    new NowPaymentsProvider().createCheckout({ ...params, currency: 'usd' })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(m.transaction).not.toHaveBeenCalled();
  expect(m.fetch).not.toHaveBeenCalled();
});

it('refuses missing webhook verification, foreign return destinations and invalid amounts before recording anything', async () => {
  const provider = new NowPaymentsProvider();
  for (const patch of [
    { successUrl: 'https://other.example.test/return' },
    { cancelUrl: 'https://user@app.example.test/return' },
    { finalPriceCents: 7000 },
    { finalPriceCents: 1.5 },
  ]) {
    await expect(
      provider.createCheckout({ ...params, ...patch })
    ).rejects.toThrow();
  }
  vi.stubEnv('NOWPAYMENTS_TEST_IPN_SECRET', '');
  await expect(provider.createCheckout(params)).rejects.toThrow();
  expect(m.transaction).not.toHaveBeenCalled();
  expect(m.fetch).not.toHaveBeenCalled();
});
it.each([
  {},
  { id: 1.5, invoice_url: 'https://invoice.example.test/fixture' },
  { id: 123, invoice_url: 'http://invoice.example.test' },
  { id: 123, invoice_url: 'https://name@invoice.example.test' },
])('never binds an invalid invoice %o', async (response) => {
  m.fetch.mockResolvedValueOnce({ ok: true, json: async () => response });
  await expect(
    new NowPaymentsProvider().createCheckout(params)
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(m.bind).not.toHaveBeenCalled();
  expect(m.update).not.toHaveBeenCalled();
});
it.each([400, 408, 409, 429, 500])(
  'retains ambiguous HTTP %s and only fails a pending rejected invoice',
  async (status) => {
    m.fetch.mockResolvedValueOnce({ ok: false, status });
    await expect(
      new NowPaymentsProvider().createCheckout(params)
    ).rejects.toThrow('NOWPayments API error');
    if (status === 400)
      expect(m.update).toHaveBeenCalledWith('tx_fixture', 'failed', undefined, [
        'pending',
      ]);
    else expect(m.update).not.toHaveBeenCalled();
  }
);
