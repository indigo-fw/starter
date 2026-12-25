import {
  applyDiscount,
  applyDiscountInCheckout,
  finalizeUsage,
  validateCode,
} from '../lib/discount-service';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DiscountType } from '@/core-payments/types/payment';
import type { DrizzleDBOrTx } from '@/server/db';

const fixture = vi.hoisted(() => {
  const read = vi.fn();
  const authorize = vi.fn();
  const lock = vi.fn();
  const mutate = vi.fn();
  const save = vi.fn();
  return {
    read,
    authorize,
    lock,
    mutate,
    save,
    tx: vi.fn(),
    serialize: vi.fn(),
    usage: vi.fn(),
    capacity: vi.fn(),
  };
});
vi.mock('@/core-subscriptions/deps', () => ({
  getSubscriptionsDeps: () => ({ authorizeDiscountUse: fixture.authorize }),
}));
vi.mock('@/server/db', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: fixture.read }) }),
    }),
    transaction: fixture.tx,
  },
}));

const quarterly = { type: DiscountType.PERCENTAGE as const, value: 15 };
const monthly = { type: DiscountType.FIXED_PRICE as const, value: 1200 };
const code = {
  id: 'synthetic-code',
  isActive: true,
  validFrom: null,
  validUntil: null,
  currentUses: 0,
  maxUses: null,
  maxUsesPerUser: 1,
  timeLimitHours: null,
  discountType: DiscountType.PERCENTAGE,
  discountValue: 99,
  trialDays: null,
  trialPriceCents: null,
  planSpecificDiscounts: {
    kind: 'plan-intervals-v1',
    plans: { 'member-eur': { monthly, quarterly } },
  },
};

beforeEach(() => {
  vi.resetAllMocks();
  fixture.authorize.mockResolvedValue(true);
  fixture.lock.mockResolvedValue([code]);
  fixture.usage.mockResolvedValue([]);
  fixture.save.mockResolvedValue([{ id: 'usage' }]);
  fixture.tx.mockImplementation((run) => run(testTransaction()));
});

function testTransaction() {
  return {
    select: (projection?: object) => ({
      from: () => ({
        where: () => ({
          limit: projection ? fixture.usage : () => ({ for: fixture.lock }),
        }),
        innerJoin: () => ({ where: () => ({ limit: fixture.capacity }) }),
      }),
    }),
    execute: fixture.serialize,
    update: () => ({ set: () => ({ where: fixture.mutate }) }),
    insert: () => ({ values: () => ({ returning: fixture.save }) }),
  } as unknown as DrizzleDBOrTx;
}

describe('interval discount eligibility', () => {
  it('refuses a full checkout reservation before modifying any usage', async () => {
    fixture.lock.mockResolvedValueOnce([
      { ...code, maxUses: 2, currentUses: 1 },
    ]);
    fixture.capacity.mockResolvedValueOnce([{ total: 1 }]);
    await expect(
      applyDiscountInCheckout(testTransaction(), {
        code: 'sample',
        userId: 'another-owner',
        planId: 'member-eur',
        interval: 'quarterly',
        expectedDiscount: quarterly,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'This discount code has reached its usage limit',
    });
    expect(fixture.lock).toHaveBeenCalledWith('no key update');
    expect(fixture.capacity).toHaveBeenCalledWith(1);
    expect(fixture.mutate).not.toHaveBeenCalled();
    expect(fixture.save).not.toHaveBeenCalled();
  });
  it('quotes the exact quarterly rule and preserves plan-wide legacy codes', async () => {
    fixture.read.mockResolvedValueOnce([code]).mockResolvedValueOnce([]);
    expect(
      await validateCode('sample', 'owner', 'member-eur', 4000, 'quarterly')
    ).toEqual({
      valid: true,
      discountId: code.id,
      discount: quarterly,
      finalPriceCents: 3400,
    });
    fixture.read
      .mockResolvedValueOnce([
        { ...code, planSpecificDiscounts: { 'member-eur': monthly } },
      ])
      .mockResolvedValueOnce([]);
    expect(
      await validateCode('sample', 'owner', 'member-eur', 4000)
    ).toMatchObject({ valid: true, discount: monthly });
  });

  it.each([
    ['member-eur', undefined],
    ['member-eur', 'yearly'],
    ['member-usd', 'quarterly'],
  ] as const)(
    'refuses an unmatched plan or interval without a usage write',
    async (plan, interval) => {
      fixture.read.mockResolvedValueOnce([code]);
      expect(
        await validateCode('sample', 'owner', plan, 4000, interval)
      ).toMatchObject({ valid: false });
      expect(fixture.read).toHaveBeenCalledTimes(1);
      await expect(
        applyDiscount('sample', 'owner', plan, interval)
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(fixture.mutate).not.toHaveBeenCalled();
      expect(fixture.save).not.toHaveBeenCalled();
    }
  );

  it('refuses malformed scope and rechecks the quoted rule before applying', async () => {
    fixture.read.mockResolvedValueOnce([
      {
        ...code,
        planSpecificDiscounts: {
          kind: 'plan-intervals-v1',
          plans: {
            'member-eur': {
              quarterly: { type: DiscountType.PERCENTAGE, value: 101 },
            },
          },
        },
      },
    ]);
    expect(
      await validateCode('sample', 'owner', 'member-eur', 4000, 'quarterly')
    ).toMatchObject({ valid: false });
    await expect(
      applyDiscount('sample', 'owner', 'member-eur', 'quarterly', monthly)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(fixture.mutate).not.toHaveBeenCalled();
    await expect(
      applyDiscount('sample', 'owner', 'member-eur', 'quarterly', quarterly)
    ).resolves.toEqual({
      usageId: 'usage',
      discountCodeId: code.id,
      discount: quarterly,
    });
    expect(fixture.mutate).toHaveBeenCalledTimes(1);
    expect(fixture.save).toHaveBeenCalledTimes(1);
  });

  it('rechecks the per-account cap under the lock before recording a scoped application', async () => {
    fixture.read.mockResolvedValueOnce([code]).mockResolvedValueOnce([]);
    const quote = await validateCode(
      'sample',
      'owner',
      'member-eur',
      4000,
      'quarterly'
    );
    expect(quote.valid).toBe(true);
    fixture.usage.mockResolvedValueOnce([{ id: 'redeemed-after-quote' }]);
    await expect(
      applyDiscount(
        'sample',
        'owner',
        'member-eur',
        'quarterly',
        quote.discount
      )
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'You have already used this discount code',
    });
    expect(fixture.serialize).toHaveBeenCalledBefore(fixture.usage);
    expect(fixture.mutate).not.toHaveBeenCalled();
    expect(fixture.save).not.toHaveBeenCalled();
  });
});

it('does not count a settlement when another callback claims the same usage', async () => {
  const lookup = vi.fn().mockResolvedValue([{ discountCodeId: code.id }]);
  const claim = vi.fn().mockResolvedValue([]);
  const update = vi.fn(() => ({
    set: () => ({ where: () => ({ returning: claim }) }),
  }));
  fixture.tx.mockImplementationOnce((run) =>
    run({
      select: vi
        .fn()
        .mockReturnValueOnce({
          from: () => ({ where: () => ({ limit: lookup }) }),
        })
        .mockReturnValueOnce({
          from: () => ({
            where: () => ({ limit: () => ({ for: fixture.lock }) }),
          }),
        })
        .mockReturnValueOnce({
          from: () => ({ where: () => ({ limit: () => [] }) }),
        }),
      update,
    })
  );
  await finalizeUsage('usage', 'subscription-reference');
  expect(fixture.lock).toHaveBeenCalledWith('no key update');
  expect(claim).toHaveBeenCalledOnce();
  expect(update).toHaveBeenCalledOnce();
});

it('refuses a replaced offer or denied eligibility under the reservation lock without changing usage', async () => {
  const tx = testTransaction();
  const input = {
    code: 'sample',
    userId: 'owner',
    planId: 'member-eur',
    interval: 'monthly' as const,
    expectedDiscount: monthly,
    expectedDiscountPriceCents: 1200,
  };
  await expect(
    applyDiscountInCheckout(tx, { ...input, expectedDiscountId: 'replaced' })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(fixture.authorize).not.toHaveBeenCalled();
  fixture.authorize.mockResolvedValue(false);
  await expect(
    applyDiscountInCheckout(tx, { ...input, expectedDiscountId: code.id })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(fixture.authorize).toHaveBeenCalledWith(
    tx,
    expect.objectContaining({
      id: code.id,
      checkout: true,
      expectedDiscountId: code.id,
      expectedDiscountPriceCents: 1200,
    })
  );
  expect(fixture.lock).toHaveBeenCalledBefore(fixture.authorize);
  await expect(
    applyDiscount('sample', 'owner', 'member-eur', 'monthly')
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(fixture.authorize).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ checkout: false })
  );
  expect(fixture.mutate).not.toHaveBeenCalled();
  expect(fixture.save).not.toHaveBeenCalled();
});

it.each([
  { isActive: false },
  { validFrom: new Date(Date.now() + 86400000) },
  { validUntil: new Date(0) },
  { currentUses: 1, maxUses: 1 },
])('rechecks ordinary eligibility after quoting %o', async (change) => {
  fixture.lock.mockResolvedValueOnce([
    { ...code, planSpecificDiscounts: null, ...change },
  ]);
  await expect(
    applyDiscountInCheckout(testTransaction(), {
      code: 'sample',
      userId: 'buyer',
      planId: 'member-eur',
      interval: 'monthly',
    })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(fixture.save).not.toHaveBeenCalled();
  expect(fixture.mutate).not.toHaveBeenCalled();
});
it.each([
  { discountValue: 101 },
  { discountValue: -20 },
  { discountValue: null },
  { discountType: DiscountType.FIXED_PRICE, discountValue: 4001 },
  {
    planSpecificDiscounts: {
      pro: { type: DiscountType.PERCENTAGE, value: 120 },
    },
  },
  {
    planSpecificDiscounts: {
      pro: { type: DiscountType.FIXED_PRICE, value: 4001 },
    },
  },
  { planSpecificDiscounts: { pro: null } },
])('never quotes a malformed or price-increasing rule %o', async (change) => {
  fixture.read
    .mockResolvedValueOnce([
      { ...code, planSpecificDiscounts: null, ...change },
    ])
    .mockResolvedValueOnce([]);
  await expect(
    validateCode('sample', 'buyer', 'pro', 4000, 'monthly')
  ).resolves.toMatchObject({ valid: false });
});
it('does not resolve inherited names as plan rules', async () => {
  fixture.read
    .mockResolvedValueOnce([
      { ...code, planSpecificDiscounts: { pro: monthly } },
    ])
    .mockResolvedValueOnce([]);
  await expect(
    validateCode('sample', 'buyer', 'constructor', 4000, 'monthly')
  ).resolves.toMatchObject({
    valid: true,
    discount: { type: DiscountType.PERCENTAGE, value: 99 },
    finalPriceCents: 40,
  });
});
