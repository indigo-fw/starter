import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type PaymentsDeps, setPaymentsDeps } from '@/core-payments/deps';
import {
  type PaymentWebhookContext,
  clearPaymentWebhookHandlers,
  dispatchPaymentEvent,
  getPaymentWebhookHandler,
  registerPaymentWebhookHandler,
} from '@/core-payments/lib/webhook-registry';
import type { WebhookEvent } from '@/core-payments/types/payment';

const ctx: PaymentWebhookContext = {
  event: { type: 'payment.completed' },
  providerId: 'stripe',
  eventId: 'evt_1',
  metadata: { type: 'token_pack', packId: 'p1' },
};

beforeEach(() => {
  clearPaymentWebhookHandlers();
});

describe('payment webhook registry', () => {
  it('routes a registered metadata type to its handler', async () => {
    registerPaymentWebhookHandler('token_pack', async (c) => ({
      handled: c.metadata.packId,
    }));
    const handler = getPaymentWebhookHandler('token_pack');
    expect(handler).toBeDefined();
    expect(await handler?.(ctx)).toEqual({ handled: 'p1' });
  });

  it('returns undefined for unregistered or missing types (subscription fallthrough)', () => {
    expect(getPaymentWebhookHandler('store_order')).toBeUndefined();
    expect(getPaymentWebhookHandler(undefined)).toBeUndefined();
  });

  it('last registration wins for the same type', async () => {
    registerPaymentWebhookHandler('store_order', async () => ({ version: 1 }));
    registerPaymentWebhookHandler('store_order', async () => ({ version: 2 }));
    expect(await getPaymentWebhookHandler('store_order')?.(ctx)).toEqual({
      version: 2,
    });
  });
});

describe('dispatchPaymentEvent', () => {
  const stubDeps = (overrides: Partial<PaymentsDeps> = {}): PaymentsDeps => ({
    getEnabledProviderConfigs: () => [],
    getPlan: () => undefined,
    getPlanByProviderPriceId: () => undefined,
    getProviderPriceId: () => null,
    resolveOrgId: async () => 'org-1',
    broadcastEvent: () => {},
    ...overrides,
  });

  const oneTimeEvent: WebhookEvent = {
    type: 'payment.completed',
    providerData: {
      metadata: { type: 'token_pack', packId: 'p1' },
      _eventId: 'evt_9',
    },
  };

  it('routes to the registered one-time handler with the echoed metadata', async () => {
    const handler = vi.fn(async () => ({ credited: true }));
    registerPaymentWebhookHandler('token_pack', handler);
    const handleSubscriptionWebhookEvent = vi.fn(async () => {});
    setPaymentsDeps(stubDeps({ handleSubscriptionWebhookEvent }));

    const result = await dispatchPaymentEvent({
      event: oneTimeEvent,
      providerId: 'stripe',
      eventId: 'evt_9',
    });

    expect(result).toEqual({ credited: true });
    expect(handler).toHaveBeenCalledWith({
      event: oneTimeEvent,
      providerId: 'stripe',
      eventId: 'evt_9',
      metadata: { type: 'token_pack', packId: 'p1' },
    });
    expect(handleSubscriptionWebhookEvent).not.toHaveBeenCalled();
  });

  it('falls through to the injected subscription handler for an untyped event', async () => {
    const handleSubscriptionWebhookEvent = vi.fn(async () => {});
    setPaymentsDeps(stubDeps({ handleSubscriptionWebhookEvent }));
    const event: WebhookEvent = {
      type: 'subscription.activated',
      organizationId: 'org-1',
    };

    await dispatchPaymentEvent({
      event,
      providerId: 'nowpayments',
      eventId: 'reconcile:tx-1',
    });

    expect(handleSubscriptionWebhookEvent).toHaveBeenCalledWith({
      event,
      providerId: 'nowpayments',
    });
  });

  it('throws (so the caller releases its claim) when nothing can take the event', async () => {
    setPaymentsDeps(stubDeps());

    await expect(
      dispatchPaymentEvent({
        event: oneTimeEvent,
        providerId: 'stripe',
        eventId: 'evt_9',
      })
    ).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
  });
});

it('shares the startup handler with a separately loaded webhook module graph', async () => {
  const first = await import('@/core-payments/lib/webhook-registry');
  const handler = vi.fn(async () => ({ credited: true }));
  first.registerPaymentWebhookHandler('token_pack', handler);
  vi.resetModules();
  const webhook = await import('@/core-payments/lib/webhook-registry');
  expect(webhook.getPaymentWebhookHandler('token_pack')).toBe(handler);
  expect(await webhook.getPaymentWebhookHandler('token_pack')?.(ctx)).toEqual({
    credited: true,
  });
  first.clearPaymentWebhookHandlers();
  expect(webhook.getPaymentWebhookHandler('token_pack')).toBeUndefined();
});
it('bounds trusted handler registrations while allowing replacement and explicit clear', () => {
  for (let i = 0; i < 64; i++)
    registerPaymentWebhookHandler('product_' + i, async () => {});
  expect(() =>
    registerPaymentWebhookHandler('product_64', async () => {})
  ).toThrow('Too many');
  expect(() =>
    registerPaymentWebhookHandler('product_0', async () => {})
  ).not.toThrow();
  clearPaymentWebhookHandlers();
  expect(() =>
    registerPaymentWebhookHandler('product_64', async () => {})
  ).not.toThrow();
});
it.each(['', 'wrong type', 'x'.repeat(65)])(
  'refuses invalid metadata handler identity %s',
  (type) => {
    expect(() => registerPaymentWebhookHandler(type, async () => {})).toThrow(
      'Invalid payment webhook registration'
    );
  }
);
it('never treats an explicitly typed one-time purchase as an untyped subscription when its handler is missing', async () => {
  const subscription = vi.fn(async () => {});
  setPaymentsDeps({
    getEnabledProviderConfigs: () => [],
    getPlan: () => undefined,
    getPlanByProviderPriceId: () => undefined,
    getProviderPriceId: () => null,
    resolveOrgId: async () => 'org',
    broadcastEvent: () => {},
    handleSubscriptionWebhookEvent: subscription,
  });
  await expect(
    dispatchPaymentEvent({
      event: {
        type: 'payment.completed',
        providerData: { metadata: { type: 'missing_product' } },
      },
      providerId: 'stripe',
      eventId: 'evt_missing',
    })
  ).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
  expect(subscription).not.toHaveBeenCalled();
});
