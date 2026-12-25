import { StripeProvider } from '../providers/stripe-provider';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ event: vi.fn(), retrieve: vi.fn() }));
vi.mock('../lib/stripe', () => ({
  getStripe: () => null,
  requireStripe: () => ({
    webhooks: { constructEvent: mocks.event },
    subscriptions: { retrieve: mocks.retrieve },
  }),
  getOrCreateStripeCustomer: vi.fn(),
}));
vi.mock('../deps', () => ({
  getPaymentsDeps: () => ({
    getPlanByProviderPriceId: (_provider: string, price: string) =>
      price === 'price_test'
        ? { id: 'pro', providerPrices: { stripe: { monthly: 'price_test' } } }
        : undefined,
  }),
}));
afterEach(() => vi.unstubAllEnvs());
function fixture() {
  return {
    subscription: {
      id: 'sub_test',
      livemode: false,
      metadata: { orgId: crypto.randomUUID() },
      customer: 'cus_test',
      status: 'active',
      items: {
        has_more: false,
        data: [
          {
            id: 'si_test',
            quantity: 1,
            current_period_start: 1699900000,
            current_period_end: 1702500000,
            price: {
              id: 'price_test',
              recurring: { interval: 'month', interval_count: 1 },
            },
          },
        ],
      },
    },
    invoice: {
      id: 'in_test',
      customer: 'cus_test',
      status: 'paid',
      billing_reason: 'subscription_cycle',
      amount_paid: 1999,
      currency: 'usd',
      status_transitions: { paid_at: 1700000000 },
      parent: {
        subscription_details: {
          subscription: 'sub_test',
          metadata: {} as Record<string, string>,
        },
      },
      lines: {
        has_more: false,
        data: [
          {
            quantity: 1,
            period: { start: 1699900000, end: 1702500000 },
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
    },
  };
}
async function run(type: string, data: ReturnType<typeof fixture>) {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local');
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'synthetic');
  mocks.retrieve.mockResolvedValue(data.subscription);
  mocks.event.mockReturnValue({
    id: 'evt_' + type,
    livemode: false,
    type,
    data: { object: data.invoice },
  });
  return new StripeProvider().handleWebhook(
    new Request('http://localhost/webhook', {
      method: 'POST',
      body: '{}',
      headers: { 'stripe-signature': 'synthetic' },
    })
  );
}
describe('Stripe subscription settlement evidence', () => {
  it('retains checkout selection only on the original invoice', async () => {
    const data = fixture();
    const checkoutId = crypto.randomUUID();
    data.invoice.parent.subscription_details.metadata.billingCheckoutId =
      checkoutId;
    expect(
      (await run('invoice.paid', data)).originalCheckoutId
    ).toBeUndefined();
    data.invoice.billing_reason = 'subscription_create';
    expect((await run('invoice.paid', data)).originalCheckoutId).toBe(
      checkoutId
    );
    expect(
      (await run('invoice.payment_succeeded', data)).originalCheckoutId
    ).toBe(checkoutId);
    data.invoice.parent.subscription_details.metadata.billingCheckoutId =
      'not-a-uuid';
    expect(
      (await run('invoice.paid', data)).originalCheckoutId
    ).toBeUndefined();
  });
  it('uses one invoice identity across paid and payment-succeeded deliveries', async () => {
    const a = await run('invoice.paid', fixture());
    const b = await run('invoice.payment_succeeded', fixture());
    expect(a.type).toBe('subscription.paid');
    expect(a.paymentReceipt).toEqual(b.paymentReceipt);
    expect(a.paymentReceipt).toMatchObject({
      reference: 'in_test',
      amountCents: 1999,
      currency: 'usd',
    });
    expect(a.periodStart?.getTime()).toBe(1699900000 * 1000);
    expect(a.interval).toBe('monthly');
    expect(a.providerData?._eventId).not.toBe(b.providerData?._eventId);
  });
  it('preserves distinct discounted first-invoice and regular renewal amounts', async () => {
    const initial = fixture();
    initial.invoice.id = 'in_initial';
    initial.invoice.billing_reason = 'subscription_create';
    initial.invoice.amount_paid = 999;
    const renewal = fixture();
    renewal.invoice.id = 'in_renewal';
    const term = renewal.invoice.lines.data[0]?.period;
    if (!term) throw new Error('Missing fixture term');
    term.start = 1702500000;
    term.end = 1705100000;
    renewal.invoice.status_transitions.paid_at = 1702500010;

    for (const [data, expectedAmount] of [
      [initial, 999],
      [renewal, 1999],
    ] as const) {
      const paid = await run('invoice.paid', data);
      const succeeded = await run('invoice.payment_succeeded', data);
      expect(paid).toMatchObject({
        type: 'subscription.paid',
        providerSubscriptionId: 'sub_test',
        providerPriceId: 'price_test',
        paymentReceipt: {
          reference: data.invoice.id,
          amountCents: expectedAmount,
          currency: 'usd',
        },
      });
      expect(succeeded.paymentReceipt).toEqual(paid.paymentReceipt);
    }
  });
  it.each([
    'unpaid',
    'customer',
    'proration',
    'pagination',
    'multiple',
    'period',
    'price',
    'recurrence',
    'quantity',
    'bad timestamp',
  ] as const)(
    'flags ambiguous %s evidence for reconciliation without failing the webhook',
    async (reason) => {
      const f = fixture();
      const line = f.invoice.lines.data[0];
      if (!line) throw new Error('Missing fixture');
      if (reason === 'unpaid') f.invoice.status = 'open';
      if (reason === 'customer') f.invoice.customer = 'cus_other';
      if (reason === 'proration')
        line.parent.subscription_item_details.proration = true;
      if (reason === 'pagination') f.invoice.lines.has_more = true;
      if (reason === 'multiple') f.invoice.lines.data.push({ ...line });
      if (reason === 'period') line.period.end = line.period.start;
      const item = f.subscription.items.data[0];
      if (!item) throw Error('Missing subscription fixture');
      if (reason === 'recurrence') item.price.recurring.interval_count = 3;
      if (reason === 'quantity') item.quantity = 2;
      if (reason === 'bad timestamp') line.period.end = Number.MAX_SAFE_INTEGER;
      if (reason === 'price') line.pricing.price_details.price = 'price_other';
      // A verified event must never answer 400: Stripe would retry it for days.
      const event = await run('invoice.paid', f);
      expect(event.type).toBe('subscription.updated');
      expect(event.providerSubscriptionId).toBeUndefined();
      expect(event.paymentReceipt).toBeUndefined();
      expect(event.providerData).toMatchObject({
        _eventId: 'evt_invoice.paid',
        unreconciledPaidInvoice: 'in_test',
      });
    }
  );
  it('does not turn a plan adjustment into a full recurring allowance', async () => {
    const f = fixture();
    f.invoice.billing_reason = 'subscription_update';
    expect((await run('invoice.paid', f)).type).toBe('subscription.updated');
  });
});

it('keeps a free trial outside paid allowance fulfilment', async () => {
  const f = fixture();
  f.subscription.status = 'trialing';
  f.invoice.billing_reason = 'subscription_create';
  f.invoice.amount_paid = 0;
  expect((await run('invoice.paid', f)).type).toBe('subscription.updated');
});
it('preserves a zero-value paid invoice for an active discounted plan', async () => {
  const f = fixture();
  f.invoice.amount_paid = 0;
  expect((await run('invoice.paid', f)).paymentReceipt?.amountCents).toBe(0);
});

it('carries the subscription organization and refuses a different processor environment', async () => {
  const data = fixture();
  expect(await run('invoice.paid', data)).toMatchObject({
    organizationId: data.subscription.metadata.orgId,
    providerCustomerId: 'cus_test',
  });
  data.subscription.livemode = true;
  await expect(run('invoice.paid', data)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});
