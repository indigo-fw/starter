import {
  PurchaseAnalyticsBrowserClient,
  handoffHostedPurchaseCheckout,
} from '../lib/purchase-browser';
import type {
  PurchaseBrowserConsent,
  PurchaseBrowserRpc,
} from '../types/purchase-browser';
import { afterEach, expect, it, vi } from 'vitest';

function fixture() {
  let actorId: string | null = crypto.randomUUID();
  const local = {
    analytics: true,
    policy: { version: '1', categories: ['necessary', 'analytics'] },
  };
  const remote: Extract<PurchaseBrowserConsent, { enabled: true }> = {
    enabled: true,
    actorId,
    measurementId: 'G-TEST123',
    policy: structuredClone(local.policy),
    revision: null,
    status: 'unknown',
  };
  const consent = vi.fn<PurchaseBrowserRpc['consent']>(async () =>
    structuredClone(remote)
  );
  const record = vi.fn<PurchaseBrowserRpc['recordConsent']>(async (input) => {
    remote.revision = crypto.randomUUID();
    remote.status = input.status;
    return { revision: remote.revision, status: input.status };
  });
  const capture = vi.fn<PurchaseBrowserRpc['captureCheckout']>(async () => ({
    status: 'captured',
  }));
  const ids = vi.fn(async () => ({
    clientId: '123.456',
    sessionId: '1794355200',
  }));
  const client = new PurchaseAnalyticsBrowserClient({
    getActorId: () => actorId,
    getLocalConsent: () => local,
    rpc: { consent, recordConsent: record, captureCheckout: capture },
    readSession: ids,
  });
  const checkout = {
    checkoutId: crypto.randomUUID(),
    kind: 'subscription' as const,
  };
  return {
    client,
    consent,
    record,
    capture,
    ids,
    local,
    remote,
    checkout,
    switchActor: () => {
      actorId = crypto.randomUUID();
    },
    signOut: () => {
      actorId = null;
    },
  };
}
afterEach(() => vi.useRealTimers());

it('does not turn a restored local grant into a server decision or collect IDs without server consent', async () => {
  const f = fixture();
  expect(f.consent).not.toHaveBeenCalled();
  expect(f.record).not.toHaveBeenCalled();
  expect(await f.client.captureCheckout(f.checkout)).toMatchObject({
    status: 'skipped',
  });
  expect(f.record).not.toHaveBeenCalled();
  expect(f.ids).not.toHaveBeenCalled();
  expect(f.capture).not.toHaveBeenCalled();
});
it('records an explicit choice and captures only the server-selected stream and revision', async () => {
  const f = fixture();
  expect(await f.client.recordDecision('granted')).toEqual({
    status: 'recorded',
    consent: 'granted',
  });
  expect(f.record.mock.calls[0]?.[0]).toMatchObject({
    expectedActorId: f.remote.actorId,
    expectedPolicy: f.local.policy,
    expectedRevision: null,
    status: 'granted',
  });
  expect(await f.client.captureCheckout(f.checkout)).toEqual({
    status: 'captured',
  });
  expect(f.ids).toHaveBeenCalledExactlyOnceWith(
    'G-TEST123',
    expect.any(AbortSignal)
  );
  expect(f.capture.mock.calls[0]?.[0]).toEqual({
    ...f.checkout,
    clientId: '123.456',
    sessionId: '1794355200',
    consentRevision: f.remote.revision,
  });
});
it('withholds collection when local consent is denied or the actor is absent', async () => {
  const f = fixture();
  f.local.analytics = false;
  expect(await f.client.captureCheckout(f.checkout)).toMatchObject({
    status: 'skipped',
  });
  expect(await f.client.recordDecision('granted')).toMatchObject({
    status: 'skipped',
  });
  f.signOut();
  expect(await f.client.recordDecision('denied')).toMatchObject({
    status: 'skipped',
  });
  expect(f.consent).not.toHaveBeenCalled();
  expect(f.ids).not.toHaveBeenCalled();
});
it('requires the displayed policy for grants and permits withdrawal after a policy change', async () => {
  const f = fixture();
  f.remote.policy.version = '2';
  expect(await f.client.recordDecision('granted')).toMatchObject({
    status: 'skipped',
  });
  expect(f.record).not.toHaveBeenCalled();
  f.local.analytics = false;
  f.local.policy.categories = ['necessary'];
  expect(await f.client.recordDecision('denied')).toEqual({
    status: 'recorded',
    consent: 'denied',
  });
});
it('never transfers a choice to a different signed-in actor', async () => {
  const f = fixture(),
    pending = Promise.withResolvers<PurchaseBrowserConsent>();
  f.consent.mockImplementationOnce(() => pending.promise);
  const result = f.client.recordDecision('granted');
  f.switchActor();
  pending.resolve(f.remote);
  expect(await result).toMatchObject({ status: 'skipped' });
  expect(f.record).not.toHaveBeenCalled();
});
it('retains the exact command and predecessor on an explicit lost-reply retry', async () => {
  const f = fixture();
  f.record.mockRejectedValueOnce(new Error('Synthetic reply lost'));
  expect(await f.client.recordDecision('granted')).toEqual({
    status: 'failed',
    reason: 'consent_not_confirmed',
  });
  expect(await f.client.captureCheckout(f.checkout)).toMatchObject({
    status: 'skipped',
  });
  expect(await f.client.retryDecision()).toEqual({
    status: 'recorded',
    consent: 'granted',
  });
  expect(f.record).toHaveBeenCalledTimes(2);
  expect(f.record.mock.calls[0]?.[0]).toEqual(f.record.mock.calls[1]?.[0]);
  expect(f.consent).toHaveBeenCalledTimes(1);
});
it('keeps only the latest queued choice and never sends a superseded grant', async () => {
  const f = fixture(),
    pending = Promise.withResolvers<PurchaseBrowserConsent>();
  f.consent.mockImplementationOnce(() => pending.promise);
  const first = f.client.recordDecision('granted');
  f.local.analytics = false;
  const second = f.client.recordDecision('denied');
  f.local.analytics = true;
  const third = f.client.recordDecision('granted');
  f.local.analytics = false;
  const last = f.client.recordDecision('denied');
  pending.resolve(f.remote);
  for (const result of await Promise.all([first, second, third]))
    expect(result).toEqual({ status: 'skipped', reason: 'superseded' });
  expect(await last).toEqual({ status: 'recorded', consent: 'denied' });
  expect(f.record).toHaveBeenCalledTimes(1);
  expect(f.record.mock.calls[0]?.[0].status).toBe('denied');
});
it('cancels a pending ID read when the user withdraws and ignores late callbacks', async () => {
  const f = fixture(),
    ids = Promise.withResolvers<{ clientId: string; sessionId: string }>();
  await f.client.recordDecision('granted');
  f.ids.mockImplementationOnce(() => ids.promise);
  const capture = f.client.captureCheckout(f.checkout);
  await vi.waitFor(() => expect(f.ids).toHaveBeenCalledTimes(1));
  f.local.analytics = false;
  expect(await f.client.recordDecision('denied')).toMatchObject({
    status: 'recorded',
  });
  ids.resolve({ clientId: '123.456', sessionId: '1794355200' });
  await capture;
  expect(f.capture).not.toHaveBeenCalled();
});
it('bounds an unresponsive RPC and does not automatically retry a decision', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.consent.mockImplementationOnce(() => new Promise(() => {}));
  const result = f.client.recordDecision('granted');
  await vi.advanceTimersByTimeAsync(2000);
  expect(await result).toEqual({
    status: 'failed',
    reason: 'consent_not_confirmed',
  });
  expect(f.consent).toHaveBeenCalledTimes(1);
  expect(f.record).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it('disposes pending work and never exposes provider failures to the checkout caller', async () => {
  const f = fixture();
  await f.client.recordDecision('granted');
  f.capture.mockRejectedValueOnce(new Error('Synthetic capture unavailable'));
  expect(await f.client.captureCheckout(f.checkout)).toEqual({
    status: 'failed',
    reason: 'capture_unavailable',
  });
  f.client.dispose();
  expect(await f.client.recordDecision('granted')).toMatchObject({
    status: 'skipped',
  });
  expect(await f.client.captureCheckout(f.checkout)).toMatchObject({
    status: 'skipped',
  });
});

it('redirects without analytics when the consent wrapper is absent', async () => {
  const f = fixture(),
    navigate = vi.fn();
  await handoffHostedPurchaseCheckout(null, f.checkout, navigate);
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(f.consent).not.toHaveBeenCalled();
});
it('always redirects after capture failure and never retries a payment', async () => {
  const f = fixture(),
    navigate = vi.fn();
  const captureCheckout = vi.fn(async () => {
    throw new Error('Synthetic analytics unavailable');
  });
  await handoffHostedPurchaseCheckout(
    { captureCheckout },
    f.checkout,
    navigate
  );
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(captureCheckout).toHaveBeenCalledTimes(1);
});
it('limits checkout attribution waiting to one second and aborts late work', async () => {
  vi.useFakeTimers();
  const f = fixture(),
    navigate = vi.fn();
  let signal: AbortSignal | undefined;
  const captureCheckout = vi.fn<
    PurchaseAnalyticsBrowserClient['captureCheckout']
  >(async (_checkout, requestSignal) => {
    signal = requestSignal;
    return new Promise(() => {});
  });
  const result = handoffHostedPurchaseCheckout(
    { captureCheckout },
    f.checkout,
    navigate
  );
  await vi.advanceTimersByTimeAsync(999);
  expect(navigate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await result;
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(signal?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
it('aborts the actual controller capture before a late ID response can be persisted', async () => {
  vi.useFakeTimers();
  const f = fixture(),
    navigate = vi.fn();
  await f.client.recordDecision('granted');
  const ids = Promise.withResolvers<{ clientId: string; sessionId: string }>();
  f.ids.mockImplementationOnce(() => ids.promise);
  const result = handoffHostedPurchaseCheckout(f.client, f.checkout, navigate);
  await vi.advanceTimersByTimeAsync(1000);
  await result;
  ids.resolve({ clientId: '123.456', sessionId: '1794355200' });
  await vi.runAllTimersAsync();
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(f.capture).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
