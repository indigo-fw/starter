// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';

import { POST as crypto } from '@/app/api/webhooks/nowpayments/route';
import { POST as stripe } from '@/app/api/webhooks/stripe/route';
import {
  clearPaymentWebhookHandlers,
  registerPaymentWebhookHandler,
} from '@/core-payments/lib/webhook-registry';
import type { WebhookEvent } from '@/core-payments/types/payment';

const state = vi.hoisted(() => ({
  event: { type: 'payment.completed' } as WebhookEvent,
  review: vi.fn(async () => [{ id: 'test' }]),
  claim: vi.fn(async () => {}),
  release: vi.fn(async () => {}),
  subscription: vi.fn(async () => {}),
  alert: vi.fn(async () => {}),
}));
vi.mock('@/core-payments/lib/factory', () => ({
  getProvider: async () => ({ handleWebhook: async () => state.event }),
}));
vi.mock('@/core/lib/email/staff-alert', () => ({
  sendStaffAlert: state.alert,
}));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));
vi.mock('@/core-subscriptions/lib/webhook-handler', () => ({
  handleSubscriptionWebhookEvent: state.subscription,
}));
vi.mock('@/server/db', () => ({
  db: {
    transaction: async (
      run: (tx: { execute: typeof state.review }) => Promise<unknown>
    ) => run({ execute: state.review }),
    insert: () => ({ values: state.claim }),
    delete: () => ({ where: state.release }),
  },
}));
vi.mock('@/server/db/schema', () => ({
  saasSubscriptionEvents: {
    providerId: 'provider_id',
    providerEventId: 'event_id',
  },
}));
beforeEach(() => {
  clearPaymentWebhookHandlers();
  vi.clearAllMocks();
  state.event = {
    type: 'payment.completed',
    providerData: {
      _eventId: 'evt_missing_product',
      payment_id: 123,
      payment_status: 'finished',
      metadata: { type: 'missing_product' },
    },
  };
});
const request = () =>
  new Request('http://localhost/api/webhooks/test', {
    method: 'POST',
    body: '{}',
  });
it.each([
  ['stripe', stripe],
  ['crypto', crypto],
] as const)(
  '%s returns retryable failure and releases its claim for a missing typed purchase handler',
  async (_name, route) => {
    expect((await route(request())).status).toBe(500);
    expect(state.claim).toHaveBeenCalledTimes(1);
    expect(state.release).toHaveBeenCalledTimes(1);
    expect(state.alert).toHaveBeenCalledTimes(1);
    expect(state.subscription).not.toHaveBeenCalled();
    registerPaymentWebhookHandler('missing_product', async () => ({
      credited: true,
    }));
    const retry = await route(request());
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ credited: true });
    expect(state.subscription).not.toHaveBeenCalled();
  }
);
it('crypto refuses a typed one-time event without an idempotency identity instead of acknowledging it as a subscription', async () => {
  state.event = {
    type: 'payment.completed',
    providerData: { metadata: { type: 'missing_product' } },
  };
  expect((await crypto(request())).status).toBe(500);
  expect(state.subscription).not.toHaveBeenCalled();
  expect(state.claim).not.toHaveBeenCalled();
  expect(state.release).not.toHaveBeenCalled();
});

it('keeps review events out of purchase handlers and retries a failed inbox insert', async () => {
  const purchase = vi.fn();
  registerPaymentWebhookHandler('token_pack', purchase);
  state.event = {
    type: 'payment.review',
    providerData: {
      _eventId: 'evt_review',
      _eventType: 'charge.refunded',
      metadata: { type: 'token_pack' },
    },
    reviewNotice: {
      eventId: 'evt_review',
      environment: 'test',
      accountScope: 'platform',
      kind: 'charge.refunded',
      occurred: 1793491200,
      amount: 100,
      original: 200,
      currency: 'USD',
      payment: 'pi_one',
      charge: 'ch_one',
    },
  };
  state.review.mockRejectedValueOnce(new Error('Unavailable'));
  expect((await stripe(request())).status).toBe(500);
  expect((await stripe(request())).status).toBe(200);
  expect(state.review).toHaveBeenCalledTimes(3);
  expect(state.claim).not.toHaveBeenCalled();
  expect(state.release).not.toHaveBeenCalled();
  expect(purchase).not.toHaveBeenCalled();
  expect(state.subscription).not.toHaveBeenCalled();
});
