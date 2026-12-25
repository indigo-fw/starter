import { beforeEach, expect, it, vi } from 'vitest';

import { StripeProvider } from '@/core-payments/providers/stripe-provider';

const f = vi.hoisted(() => ({
  customer: vi.fn(),
  list: vi.fn(),
  portal: vi.fn(),
  create: vi.fn(),
  retained: vi.fn(),
}));
vi.mock('@/core-payments/deps', () => ({
  getPaymentsDeps: () => ({ getActiveSubscriptionForOrg: f.retained }),
}));
vi.mock('@/core-payments/lib/stripe', () => ({
  getStripe: () => ({}),
  getOrCreateStripeCustomer: f.create,
  requireStripe: () => ({
    customers: { retrieve: f.customer, listPaymentMethods: f.list },
    billingPortal: { sessions: { create: f.portal } },
  }),
}));
const target = 'https://billing.example.invalid/portal';
const open = () =>
  new StripeProvider().createPortalSession(
    'org',
    'https://example.invalid/account/billing',
    'cus_1'
  );
beforeEach(() => {
  vi.resetAllMocks();
  f.retained.mockResolvedValue({ providerCustomerId: 'cus_1' });
  f.customer.mockResolvedValue({ id: 'cus_1', metadata: { orgId: 'org' } });
  f.portal.mockResolvedValue({ customer: 'cus_1', url: target });
});
it('binds a portal to an already retained merchant customer', async () => {
  expect(await open()).toBe(target);
  expect(f.create).not.toHaveBeenCalled();
  expect(f.portal).toHaveBeenCalledExactlyOnceWith({
    customer: 'cus_1',
    return_url: 'https://example.invalid/account/billing',
  });
});
it.each([null, { providerCustomerId: 'cus_2' }])(
  'never creates a customer or opens the portal after a lost mapping',
  async (retained) => {
    f.retained.mockResolvedValue(retained);
    await expect(open()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(f.customer).not.toHaveBeenCalled();
    expect(f.portal).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  }
);
it.each([
  { id: 'cus_1', deleted: true },
  { id: 'cus_1', metadata: {} },
  { id: 'cus_1', metadata: { orgId: 'other' } },
  { id: 'cus_2', metadata: { orgId: 'org' } },
])('refuses mismatched merchant evidence', async (customer) => {
  f.customer.mockResolvedValue(customer);
  await expect(open()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(f.portal).not.toHaveBeenCalled();
});
it('refuses a session minted for another customer', async () => {
  f.portal.mockResolvedValue({ customer: 'cus_2', url: target });
  await expect(open()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});

const cards = () => new StripeProvider().listPaymentMethods('org', 'cus_1');
const method = {
  id: 'pm_1',
  customer: 'cus_1',
  allow_redisplay: 'always',
  type: 'card',
  card: {
    last4: '1234',
    brand: 'visa',
    exp_month: 9,
    exp_year: 2033,
    fingerprint: 'private',
  },
  billing_details: { name: 'private' },
};
it('lists only redisplayable, masked cards and labels the customer invoice default', async () => {
  f.customer.mockResolvedValue({
    id: 'cus_1',
    metadata: { orgId: 'org' },
    invoice_settings: { default_payment_method: { id: 'pm_1' } },
  });
  f.list.mockResolvedValue({
    data: [
      method,
      {
        ...method,
        id: 'pm_2',
        customer: { id: 'cus_1' },
        card: { ...method.card, brand: 'other' },
      },
    ],
    has_more: true,
  });
  const card = {
    last4: '1234',
    brand: 'Visa',
    expiryMonth: 9,
    expiryYear: 2033,
    invoiceDefault: true,
  };
  await expect(cards()).resolves.toStrictEqual({
    cards: [card, { ...card, brand: null, invoiceDefault: false }],
    hasMore: true,
  });
  expect(f.list).toHaveBeenCalledExactlyOnceWith('cus_1', {
    type: 'card',
    allow_redisplay: 'always',
    limit: 20,
  });
  expect(f.create).not.toHaveBeenCalled();
});
it.each([
  { customer: 'cus_2' },
  { customer: null },
  { allow_redisplay: 'limited' },
  { allow_redisplay: 'unspecified' },
  { id: 'invalid' },
  { type: 'link' },
  { card: { ...method.card, last4: '1234567890123456' } },
  { card: { ...method.card, exp_month: 13 } },
])('rejects invalid method evidence %j', async (change) => {
  f.list.mockResolvedValue({
    data: [{ ...method, ...change }],
    has_more: false,
  });
  await expect(cards()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});
it('rejects duplicate methods and a changed customer while loading', async () => {
  f.list
    .mockResolvedValueOnce({ data: [method, method], has_more: false })
    .mockResolvedValue({ data: [method], has_more: false });
  await expect(cards()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  f.customer
    .mockResolvedValueOnce({ id: 'cus_1', metadata: { orgId: 'org' } })
    .mockResolvedValue({ id: 'cus_1', metadata: { orgId: 'other' } });
  await expect(cards()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  f.retained.mockResolvedValue(null);
  await expect(cards()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(f.list).toHaveBeenCalledTimes(2);
});

it.each(['retained', 'merchant'])(
  'withholds the URL after a %s ownership change while opening',
  async (change) => {
    f.portal.mockImplementationOnce(async () => {
      if (change === 'retained') f.retained.mockResolvedValue(null);
      else
        f.customer.mockResolvedValue({
          id: 'cus_1',
          metadata: { orgId: 'other' },
        });
      return { customer: 'cus_1', url: target };
    });
    await expect(open()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(f.portal).toHaveBeenCalledOnce();
  }
);
