import {
  discountCatalogue,
  requireCurrentCatalogue,
} from '../lib/discount-catalogue';
import { describe, expect, it } from 'vitest';

import { DiscountType } from '@/core-payments/types/payment';

const plan = {
  id: 'pro-eur',
  currency: 'EUR',
  priceMonthly: 1200,
  priceQuarterly: 3000,
  priceYearly: 0,
};
const catalogue = discountCatalogue([plan]);
const scope = {
  kind: 'plan-intervals-v1',
  plans: {
    'pro-eur': { quarterly: { type: DiscountType.FIXED_PRICE, value: 2000 } },
  },
};
describe('staff interval offer catalogue', () => {
  it('exposes only the installed priced periods without guessing a default', () => {
    expect(catalogue.options).toEqual([
      {
        plan: 'pro-eur',
        interval: 'monthly',
        currency: 'eur',
        priceCents: 1200,
      },
      {
        plan: 'pro-eur',
        interval: 'quarterly',
        currency: 'eur',
        priceCents: 3000,
      },
    ]);
    expect(() =>
      requireCurrentCatalogue(catalogue, catalogue.revision, scope)
    ).not.toThrow();
    expect(
      discountCatalogue([{ ...plan, priceQuarterly: undefined }]).options
    ).toHaveLength(1);
  });
  it.each([{ currency: 'USD' }, { priceQuarterly: 3100 }, { id: 'other' }])(
    'rejects a stale catalogue %o',
    (change) => {
      const next = discountCatalogue([{ ...plan, ...change }]);
      expect(() =>
        requireCurrentCatalogue(next, catalogue.revision, scope)
      ).toThrow(/catalogue changed/);
    }
  );
  it.each([0, 3000, 3001, -1, 10.5])(
    'rejects an invalid first charge %s',
    (value) => {
      expect(() =>
        requireCurrentCatalogue(catalogue, catalogue.revision, {
          ...scope,
          plans: {
            'pro-eur': { quarterly: { type: DiscountType.FIXED_PRICE, value } },
          },
        })
      ).toThrow();
    }
  );
  it('rejects unavailable plans, unknown periods, missing evidence and duplicate plan ids', () => {
    expect(() =>
      requireCurrentCatalogue(catalogue, undefined, scope)
    ).toThrow();
    for (const plans of [
      { missing: { monthly: { type: 'fixed_price', value: 100 } } },
      { 'pro-eur': { yearly: { type: 'fixed_price', value: 100 } } },
      { 'pro-eur': { monthly: undefined } },
    ])
      expect(() =>
        requireCurrentCatalogue(catalogue, catalogue.revision, {
          ...scope,
          plans,
        })
      ).toThrow();
    expect(() => discountCatalogue([plan, plan])).toThrow();
  });
});
