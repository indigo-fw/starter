import { createDiscount, updateDiscount } from '../routers/discount-codes';
import { expect, it } from 'vitest';

import { DiscountType } from '@/core-payments/types/payment';

const id = crypto.randomUUID();

it('applies defaults only when creating a code', () => {
  expect(
    createDiscount.parse({
      code: 'local',
      discountType: DiscountType.PERCENTAGE,
    })
  ).toMatchObject({
    code: 'LOCAL',
    isActive: true,
    maxUses: null,
    maxUsesPerUser: 1,
    validUntil: null,
  });
  expect(updateDiscount.parse({ id, isActive: false })).toStrictEqual({
    id,
    isActive: false,
  });
});
it('keeps explicit nullable clears and never reactivates a disabled code on rename', () => {
  expect(
    updateDiscount.parse({ id, code: 'new', validUntil: null, maxUses: null })
  ).toStrictEqual({ id, code: 'NEW', validUntil: null, maxUses: null });
});
it('rejects invalid limits before storing them', () => {
  for (const maxUses of [0, -1, 1.5, 2147483648])
    expect(updateDiscount.safeParse({ id, maxUses }).success).toBe(false);
});

it('validates plan-wide overrides with the same rule shapes as checkout', () => {
  for (const value of [-1, 101, Number.POSITIVE_INFINITY]) {
    expect(
      updateDiscount.safeParse({
        id,
        planSpecificDiscounts: {
          pro: { type: DiscountType.PERCENTAGE, value },
        },
      }).success
    ).toBe(false);
  }
  expect(
    updateDiscount.safeParse({
      id,
      planSpecificDiscounts: {
        pro: { type: DiscountType.FIXED_PRICE, value: 1.2 },
      },
    }).success
  ).toBe(false);
  expect(
    updateDiscount.safeParse({
      id,
      planSpecificDiscounts: {
        pro: { type: DiscountType.TRIAL, trialDays: 1 },
      },
    }).success
  ).toBe(false);
  expect(
    updateDiscount.safeParse({ id, trialPriceCents: 2147483648 }).success
  ).toBe(false);
});

it('normalizes codes without accepting empty or expanded overlong values', () => {
  expect(updateDiscount.parse({ id, code: '  spring  ' })).toEqual({
    id,
    code: 'SPRING',
  });
  for (const code of ['    ', 'ß'.repeat(50)])
    expect(updateDiscount.safeParse({ id, code }).success).toBe(false);
});
