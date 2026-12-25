import { stripeBillingInterval } from '../lib/stripe-interval';
import { StripeProvider } from '../providers/stripe-provider';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  constructEvent: vi.fn(),
  retrieve: vi.fn(),
  revision: vi.fn(async (_provider: string, _ref: string) => 'a'.repeat(64)),
}));
vi.mock('../lib/stripe', () => ({
  getStripe: () => null,
  requireStripe: () => ({
    webhooks: { constructEvent: mocks.constructEvent },
    subscriptions: { retrieve: mocks.retrieve },
  }),
  getOrCreateStripeCustomer: vi.fn(),
}));
vi.mock('../deps', () => ({
  getPaymentsDeps: () => ({
    readSubscriptionRevision: mocks.revision,
    getPlanByProviderPriceId: (_provider: string, price: string) =>
      ['price_quarter', 'price_synthetic'].includes(price)
        ? {
            id: 'pro',
            providerPrices: {
              stripe: {
                monthly: 'price_synthetic',
                quarterly: 'price_quarter',
              },
            },
          }
        : undefined,
  }),
}));
afterEach(() => vi.unstubAllEnvs());
describe('Stripe recurrence mapping', () => {
  it.each([
    ['month', 1, 'monthly'],
    ['month', 3, 'quarterly'],
    ['year', 1, 'yearly'],
  ] as const)('maps %s x %s', (interval, interval_count, expected) => {
    expect(stripeBillingInterval({ interval, interval_count })).toBe(expected);
  });
  it('does not guess unsupported recurrence', () => {
    expect(
      stripeBillingInterval({ interval: 'week', interval_count: 1 })
    ).toBeUndefined();
    expect(
      stripeBillingInterval({ interval: 'month', interval_count: 6 })
    ).toBeUndefined();
    expect(stripeBillingInterval(null)).toBeUndefined();
  });
  it.each(['checkout.session.completed', 'customer.subscription.updated'])(
    'preserves quarter recurrence from %s despite a short first period',
    async (type) => {
      vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local');
      vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'synthetic');
      const subscription = {
        id: 'sub_synthetic',
        customer: 'cus_synthetic',
        livemode: false,
        status: 'active',
        cancel_at_period_end: false,
        items: {
          has_more: false,
          data: [
            {
              quantity: 1,
              price: {
                id: 'price_quarter',
                recurring: { interval: 'month', interval_count: 3 },
              },
              current_period_start: 100000,
              current_period_end: 100000 + 86400 * 3,
            },
          ],
        },
      };
      mocks.retrieve.mockResolvedValue(subscription);
      mocks.constructEvent.mockReturnValue({
        id: 'evt_synthetic',
        livemode: false,
        type,
        data: {
          object:
            type === 'checkout.session.completed'
              ? {
                  metadata: { orgId: 'org_synthetic' },
                  payment_status: 'paid',
                  subscription: 'sub_synthetic',
                  customer: 'cus_synthetic',
                }
              : subscription,
        },
      });
      const result = await new StripeProvider().handleWebhook(
        new Request('http://localhost/webhook', {
          method: 'POST',
          body: 'synthetic',
          headers: { 'stripe-signature': 'synthetic' },
        })
      );
      expect(result.interval).toBe('quarterly');
      expect(result.periodEnd?.getTime()).toBe((100000 + 86400 * 3) * 1000);
    }
  );
});

describe('Stripe subscription delivery order', () => {
  const customer = 'cus_synthetic';
  const id = 'sub_synthetic';
  const current = {
    id,
    customer: { id: customer },
    livemode: false,
    status: 'past_due',
    latest_invoice: { id: 'in_current' },
    metadata: { orgId: 'org_synthetic' },
    items: {
      has_more: false,
      data: [
        {
          quantity: 1,
          price: {
            id: 'price_synthetic',
            recurring: { interval: 'month', interval_count: 1 },
          },
          current_period_start: 500,
          current_period_end: 600,
        },
      ],
    },
  };
  const failed = {
    id: 'in_current',
    customer,
    parent: { subscription_details: { subscription: { id } } },
    lines: { data: [{ subscription: id }] },
  };
  async function deliver(object: unknown, type = 'invoice.payment_failed') {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local');
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'synthetic');
    mocks.constructEvent.mockReturnValue({
      id: 'evt_synthetic',
      livemode: false,
      type,
      data: { object },
    });
    return new StripeProvider().handleWebhook(
      new Request('http://localhost/webhook', {
        method: 'POST',
        body: 'synthetic',
        headers: { 'stripe-signature': 'synthetic' },
      })
    );
  }
  it.each(['customer.subscription.updated', 'invoice.payment_failed'])(
    'observes local state before asking for the current processor state for %s',
    async (type) => {
      mocks.retrieve.mockClear().mockResolvedValue(current);
      mocks.revision.mockClear();
      const result = await deliver(
        type === 'invoice.payment_failed' ? failed : current,
        type
      );
      expect(mocks.revision).toHaveBeenCalledExactlyOnceWith('stripe', id);
      expect(mocks.revision).toHaveBeenCalledBefore(mocks.retrieve);
      expect(result.subscriptionRevision).toBe('a'.repeat(64));
      expect(result.providerData).not.toHaveProperty('subscriptionRevision');
    }
  );
  it('refuses a broken local subscription read before a failed invoice can change status', async () => {
    mocks.retrieve.mockClear();
    mocks.revision.mockRejectedValueOnce(Error('Unavailable'));
    await expect(deliver(failed)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(mocks.retrieve).not.toHaveBeenCalled();
  });
  it('reports the current failed invoice and carries customer and observed term to the lock', async () => {
    mocks.retrieve.mockResolvedValue(current);
    expect(await deliver(failed)).toMatchObject({
      type: 'payment.failed',
      providerSubscriptionId: id,
      providerCustomerId: customer,
      organizationId: 'org_synthetic',
      periodStart: new Date(500000),
      periodEnd: new Date(600000),
    });
    expect(mocks.retrieve).toHaveBeenLastCalledWith(id);
  });
  it.each([
    { latest_invoice: 'in_next' },
    { status: 'active' },
    { status: 'canceled' },
    { status: 'trialing' },
  ])('drops obsolete failure with %o', async (changes) => {
    mocks.retrieve.mockResolvedValue({ ...current, ...changes });
    const result = await deliver(failed);
    expect(result.type).toBe('subscription.updated');
    expect(result.providerSubscriptionId).toBeUndefined();
    expect(result.organizationId).toBeUndefined();
  });
  it.each([
    { id: 'sub_other' },
    { customer: 'cus_other' },
    { livemode: true },
    { items: { data: [] } },
  ])('refuses contradictory or incomplete evidence %o', async (changes) => {
    mocks.retrieve.mockResolvedValue({ ...current, ...changes });
    await expect(deliver(failed)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
  });
  it('does not choose between conflicting invoice lines', async () => {
    mocks.retrieve.mockClear();
    await expect(
      deliver({ ...failed, lines: { data: [{ subscription: 'sub_other' }] } })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(mocks.retrieve).not.toHaveBeenCalled();
  });
  it('uses the recovered status on delayed updates, retaining verified identity', async () => {
    mocks.retrieve.mockResolvedValue({ ...current, status: 'active' });
    expect(
      await deliver(current, 'customer.subscription.updated')
    ).toMatchObject({
      type: 'subscription.updated',
      status: 'active',
      providerCustomerId: customer,
      organizationId: 'org_synthetic',
    });
    await expect(
      deliver(
        { ...current, customer: 'cus_other' },
        'customer.subscription.updated'
      )
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });
  it.each([
    'unknown',
    'empty',
    'more',
    'multiple',
    'weekly',
    'wrong recurrence',
    'quantity',
    'invalid period',
    'overflow',
  ])('holds %s pricing before activation and plan changes', async (reason) => {
    const item = current.items.data[0];
    if (!item) throw new Error('Missing fixture');
    const changed = structuredClone(item);
    if (reason === 'unknown') changed.price.id = 'price_retired';
    if (reason === 'weekly') changed.price.recurring.interval = 'week';
    if (reason === 'wrong recurrence')
      changed.price.recurring.interval_count = 3;
    if (reason === 'quantity') changed.quantity = 2;
    if (reason === 'invalid period')
      changed.current_period_end = changed.current_period_start;
    if (reason === 'overflow')
      changed.current_period_end = Number.MAX_SAFE_INTEGER;
    mocks.retrieve.mockResolvedValue({
      ...current,
      status: 'active',
      items: {
        has_more: reason === 'more',
        data:
          reason === 'empty'
            ? []
            : reason === 'multiple'
              ? [changed, item]
              : [changed],
      },
    });
    for (const [type, object] of [
      ['customer.subscription.updated', current],
      [
        'checkout.session.completed',
        {
          metadata: current.metadata,
          subscription: id,
          customer,
          payment_status: 'paid',
        },
      ],
    ] as const) {
      await expect(deliver(object, type)).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
      });
    }
  });
  it.each([
    ['paid', 'past_due'],
    ['paid', 'paused'],
    ['paid', 'incomplete'],
    ['paid', 'unpaid'],
    ['unknown', 'active'],
    [undefined, 'active'],
  ])(
    'holds checkout with payment %s and status %s',
    async (payment_status, status) => {
      mocks.retrieve.mockResolvedValue({ ...current, status });
      await expect(
        deliver(
          {
            metadata: current.metadata,
            subscription: id,
            customer,
            payment_status,
          },
          'checkout.session.completed'
        )
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    }
  );
  it('keeps a no-payment trial while waiting for asynchronous checkout settlement', async () => {
    const session = { metadata: current.metadata, subscription: id, customer };
    mocks.retrieve
      .mockClear()
      .mockResolvedValue({ ...current, status: 'trialing' });
    const pending = await deliver(
      { ...session, payment_status: 'unpaid' },
      'checkout.session.completed'
    );
    expect(pending.type).not.toBe('subscription.activated');
    expect(mocks.retrieve).not.toHaveBeenCalled();
    expect(
      await deliver(
        { ...session, payment_status: 'no_payment_required' },
        'checkout.session.completed'
      )
    ).toMatchObject({ type: 'subscription.activated', status: 'trialing' });
  });
  it.each([
    'checkout.session.completed',
    'checkout.session.async_payment_succeeded',
  ])(
    'observes local state before %s retrieves membership data',
    async (type) => {
      mocks.retrieve
        .mockClear()
        .mockResolvedValue({ ...current, status: 'active' });
      mocks.revision.mockClear();
      const event = await deliver(
        {
          metadata: { ...current.metadata, subscriptionRevision: 'forged' },
          subscription: id,
          customer,
          payment_status: 'paid',
        },
        type
      );
      expect(mocks.revision).toHaveBeenCalledExactlyOnceWith('stripe', id);
      expect(mocks.revision).toHaveBeenCalledBefore(mocks.retrieve);
      expect(event.subscriptionRevision).toBe('a'.repeat(64));
    }
  );
  it('refuses a session whose original product differs from the current plan', async () => {
    mocks.retrieve.mockResolvedValue({ ...current, status: 'active' });
    await expect(
      deliver(
        {
          metadata: { ...current.metadata, planId: 'other' },
          subscription: id,
          customer,
          payment_status: 'paid',
        },
        'checkout.session.completed'
      )
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });
  it('routes terminal updates and deletions through the same cancellation guard', async () => {
    const ended = { ...current, status: 'canceled', items: { data: [] } };
    mocks.retrieve.mockResolvedValue(ended);
    for (const result of [
      await deliver(current, 'customer.subscription.updated'),
      await deliver(ended, 'customer.subscription.deleted'),
    ])
      expect(result).toMatchObject({
        type: 'subscription.canceled',
        providerCustomerId: customer,
        providerSubscriptionId: id,
        organizationId: 'org_synthetic',
      });
  });
});
