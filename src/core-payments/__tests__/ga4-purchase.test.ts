// @vitest-environment node
import { type Ga4PurchaseInput, prepareGa4Purchase } from '../lib/ga4-purchase';
import { afterEach, expect, it, vi } from 'vitest';

const now = new Date('2026-11-11T00:10:00Z');
function fixture(): Ga4PurchaseInput {
  const scope = {
    deploymentId: '00000000-0000-4000-8000-000000000001',
    siteId: '00000000-0000-4000-8000-000000000002',
    organizationId: '00000000-0000-4000-8000-000000000003',
    measurementId: 'G-SYNTHETIC1',
  };
  const nativePaymentId = '00000000-0000-4000-8000-000000000004';
  return {
    payment: {
      scope: { ...scope },
      nativePaymentId,
      kind: 'subscription',
      state: 'settled',
      receipt: {
        reference: 'invoice-private',
        amountCents: 1234,
        currency: 'eur',
        paidAt: new Date('2026-11-11T00:05:00Z'),
      },
      taxCents: 100,
      shippingCents: 34,
    },
    currentAnalyticsConsent: 'granted',
    attribution: {
      scope: { ...scope },
      nativePaymentId,
      analyticsConsent: 'granted',
      capturedAt: new Date('2026-11-11T00:01:00Z'),
      clientId: '123456.1794355200',
      sessionId: '1794355200',
    },
  };
}
afterEach(() => vi.unstubAllGlobals());

it('prepares matching browser/server identities and exact native amounts without side effects', () => {
  const fetch = vi.fn(() => {
    throw new Error('Network forbidden');
  });
  vi.stubGlobal('fetch', fetch);
  const f = fixture();
  const before = JSON.stringify(f);
  const result = prepareGa4Purchase(f, now);
  expect(result.status).toBe('prepared');
  if (result.status !== 'prepared') throw new Error('Expected preparation');
  expect(result.browserEvent.ecommerce).toEqual({
    transaction_id: result.transactionId,
    currency: 'EUR',
    value: 11,
    tax: 1,
    shipping: 0.34,
    items: [{ item_id: 'subscription', price: 11, quantity: 1 }],
  });
  expect(result.measurementPayload).toEqual({
    client_id: '123456.1794355200',
    timestamp_micros: f.payment.receipt.paidAt.getTime() * 1000,
    consent: { ad_user_data: 'DENIED', ad_personalization: 'DENIED' },
    events: [
      {
        name: 'purchase',
        params: { ...result.browserEvent.ecommerce, session_id: '1794355200' },
      },
    ],
  });
  expect(result.transactionId).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(result)).not.toContain('invoice-private');
  expect(JSON.stringify(result)).not.toContain(f.payment.scope.organizationId);
  expect(JSON.stringify(f)).toBe(before);
  expect(fetch).not.toHaveBeenCalled();
  const browserItem = result.browserEvent.ecommerce.items[0];
  if (!browserItem) throw new Error('Missing purchase item');
  browserItem.quantity = 2;
  expect(result.measurementPayload.events[0]?.params.items[0]?.quantity).toBe(
    1
  );
});

it('keeps receipt replay stable and gives later charges and other deployments distinct identities', () => {
  const f = fixture();
  const first = prepareGa4Purchase(f, now);
  expect(prepareGa4Purchase(structuredClone(f), now)).toEqual(first);
  if (first.status !== 'prepared' || !f.attribution)
    throw new Error('Missing fixture');
  f.payment.nativePaymentId = f.attribution.nativePaymentId =
    '00000000-0000-4000-8000-000000000005';
  const renewal = prepareGa4Purchase(f, now);
  expect(renewal.status === 'prepared' && renewal.transactionId).not.toBe(
    first.transactionId
  );
  f.payment.scope.deploymentId = f.attribution.scope.deploymentId =
    '00000000-0000-4000-8000-000000000006';
  const other = prepareGa4Purchase(f, now);
  expect(other.status === 'prepared' && other.transactionId).not.toBe(
    renewal.status === 'prepared' && renewal.transactionId
  );
});

it.each(['pending', 'failed', 'refunded', 'unknown'] as const)(
  'refuses %s without treating it as a purchase',
  (state) => {
    const f = fixture();
    f.payment.state = state;
    expect(prepareGa4Purchase(f, now)).toEqual({
      status: 'skipped',
      reason: 'not_settled',
    });
  }
);
it.each(['denied', 'unknown'] as const)(
  'requires both capture and current consent: %s',
  (consent) => {
    const f = fixture();
    f.currentAnalyticsConsent = consent;
    expect(prepareGa4Purchase(f, now)).toEqual({
      status: 'skipped',
      reason: 'consent_missing',
    });
    f.currentAnalyticsConsent = 'granted';
    if (!f.attribution) throw new Error('Missing fixture');
    f.attribution.analyticsConsent = consent;
    expect(prepareGa4Purchase(f, now)).toEqual({
      status: 'skipped',
      reason: 'consent_missing',
    });
  }
);
it('does not invent browser identity for absent attribution or free trials', () => {
  const f = fixture();
  f.attribution = null;
  expect(prepareGa4Purchase(f, now)).toEqual({
    status: 'skipped',
    reason: 'attribution_missing',
  });
  f.payment.receipt.amountCents = 0;
  f.payment.taxCents = 0;
  f.payment.shippingCents = 0;
  expect(prepareGa4Purchase(f, now)).toEqual({
    status: 'skipped',
    reason: 'zero_amount',
  });
});
it.each([
  'deploymentId',
  'siteId',
  'organizationId',
  'measurementId',
  'nativePaymentId',
] as const)('rejects foreign %s attribution', (key) => {
  const f = fixture();
  if (!f.attribution) throw new Error('Missing fixture');
  if (key === 'nativePaymentId')
    f.attribution.nativePaymentId = '00000000-0000-4000-8000-000000000009';
  else
    f.attribution.scope[key] =
      key === 'measurementId'
        ? 'G-OTHER111'
        : '00000000-0000-4000-8000-000000000009';
  expect(prepareGa4Purchase(f, now)).toEqual({
    status: 'skipped',
    reason: 'scope_mismatch',
  });
});
it('excludes stale renewal attribution and invalid time ordering', () => {
  const f = fixture();
  if (!f.attribution) throw new Error('Missing fixture');
  expect(prepareGa4Purchase(f, new Date('2026-11-12T00:00:00.001Z'))).toEqual({
    status: 'skipped',
    reason: 'attribution_outside_session',
  });
  f.attribution.capturedAt = new Date('2026-11-11T00:06:00Z');
  expect(prepareGa4Purchase(f, now)).toEqual({
    status: 'skipped',
    reason: 'attribution_outside_session',
  });
  f.attribution.capturedAt = new Date('2026-11-10T23:59:00Z');
  expect(prepareGa4Purchase(f, now)).toEqual({
    status: 'skipped',
    reason: 'attribution_outside_session',
  });
});
it('refuses future and expired payment times instead of shifting the event to now', () => {
  const f = fixture();
  f.payment.receipt.paidAt = new Date(now.getTime() + 1);
  expect(prepareGa4Purchase(f, now)).toEqual({
    status: 'skipped',
    reason: 'payment_in_future',
  });
  f.payment.receipt.paidAt = new Date(now.getTime() - 72 * 60 * 60 * 1000 - 1);
  expect(prepareGa4Purchase(f, now)).toEqual({
    status: 'skipped',
    reason: 'payment_too_old',
  });
});
it.each(['JPY', 'KWD'])(
  'rejects unsupported %s minor-unit scale',
  (currency) => {
    const f = fixture();
    f.payment.receipt.currency = currency;
    expect(() => prepareGa4Purchase(f, now)).toThrow('two decimal minor units');
  }
);
it('rejects invalid amounts, identifiers, unknown data and invalid clocks with safe errors', () => {
  const f = fixture();
  f.payment.taxCents = 1235;
  expect(() => prepareGa4Purchase(f, now)).toThrow(
    'Invalid purchase measurement'
  );
  expect(() => prepareGa4Purchase(fixture(), new Date(NaN))).toThrow(
    'Invalid purchase measurement input'
  );
  for (const change of [
    (v: Ga4PurchaseInput) => {
      v.payment.receipt.amountCents = 1.5;
    },
    (v: Ga4PurchaseInput) => {
      v.payment.receipt.amountCents = -1;
    },
    (v: Ga4PurchaseInput) => {
      v.payment.receipt.paidAt = new Date(NaN);
    },
    (v: Ga4PurchaseInput) => {
      if (v.attribution) v.attribution.clientId = 'private@example.invalid';
    },
    (v: Ga4PurchaseInput) => {
      if (v.attribution) v.attribution.sessionId = '1794355200x';
    },
    (v: Ga4PurchaseInput) => {
      Object.assign(v.payment.receipt, {
        customerEmail: 'private@example.invalid',
      });
    },
  ]) {
    const value = fixture();
    change(value);
    expect(() => prepareGa4Purchase(value, now)).toThrow(
      'Invalid purchase measurement input'
    );
  }
});
