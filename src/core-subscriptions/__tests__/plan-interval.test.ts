import {
  billingIntervalMonths,
  compareBillingRates,
  getPlanIntervalPrice,
  isBillingInterval,
} from '../lib/plan-interval';
import { describe, expect, it } from 'vitest';

describe('Explicit plan intervals', () => {
  const plan = {
    priceMonthly: 4900,
    priceQuarterly: 12900,
    priceYearly: 49000,
  };
  it('keeps the full quarterly price and three-month revenue divisor', () => {
    expect(getPlanIntervalPrice(plan, 'quarterly')).toBe(12900);
    expect(billingIntervalMonths('quarterly')).toBe(3);
  });
  it('does not invent a quarterly price from monthly or yearly prices', () => {
    expect(
      getPlanIntervalPrice(
        { priceMonthly: 4900, priceYearly: 49000 },
        'quarterly'
      )
    ).toBeUndefined();
  });
  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid configured cents %s',
    (priceQuarterly) => {
      expect(
        getPlanIntervalPrice({ ...plan, priceQuarterly }, 'quarterly')
      ).toBeUndefined();
    }
  );
  it('retains monthly/yearly meanings and rejects unknown intervals', () => {
    expect(getPlanIntervalPrice(plan, 'monthly')).toBe(4900);
    expect(getPlanIntervalPrice(plan, 'yearly')).toBe(49000);
    expect(billingIntervalMonths('monthly')).toBe(1);
    expect(billingIntervalMonths('yearly')).toBe(12);
    expect(isBillingInterval('quarterly')).toBe(true);
    expect(isBillingInterval('weekly')).toBe(false);
  });
});

describe('Public billing rate comparisons', () => {
  const base = { priceCents: 1999, units: 1, currency: 'EUR' };
  it('uses the full interval for savings and marks rounded equivalents', () => {
    expect(
      compareBillingRates({ ...base, priceCents: 6999, units: 12 }, base)
    ).toEqual({ displayCents: 583, approximate: true, savingsPercent: 70 });
    expect(
      compareBillingRates({ ...base, priceCents: 3999, units: 3 }, base)
    ).toEqual({ displayCents: 1333, approximate: false, savingsPercent: 33 });
    expect(
      compareBillingRates(
        { ...base, priceCents: 3999, units: 2900 },
        { ...base, priceCents: 1499, units: 1000 },
        1000
      )
    ).toEqual({ displayCents: 1379, approximate: true, savingsPercent: 8 });
    expect(
      compareBillingRates({ ...base, priceCents: 3999, units: 2 }, base)
        ?.savingsPercent
    ).toBe(0);
  });
  it('keeps comparisons exact past the safe product range and omits invalid offers', () => {
    const large = {
      ...base,
      priceCents: Number.MAX_SAFE_INTEGER,
      units: 1000000000,
    };
    expect(compareBillingRates(large, large)?.savingsPercent).toBe(0);
    expect(
      compareBillingRates(large, base, Number.MAX_SAFE_INTEGER)
    ).toBeUndefined();
    expect(
      compareBillingRates(base, { ...base, currency: 'USD' })
    ).toBeUndefined();
    for (const n of [0, -1, 1.3, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        compareBillingRates(base, { ...base, priceCents: n })
      ).toBeUndefined();
      expect(compareBillingRates({ ...base, units: n }, base)).toBeUndefined();
      expect(compareBillingRates(base, base, n)).toBeUndefined();
    }
  });
});
