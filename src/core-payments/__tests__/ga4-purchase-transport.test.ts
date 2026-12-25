import { type Ga4PurchaseInput, prepareGa4Purchase } from '../lib/ga4-purchase';
import { createGa4PurchaseTransport } from '../lib/ga4-purchase-transport';
import { expect, it, vi } from 'vitest';

function request() {
  const now = new Date('2026-11-11T03:00:00Z');
  const scope = {
    deploymentId: crypto.randomUUID(),
    siteId: crypto.randomUUID(),
    organizationId: crypto.randomUUID(),
    measurementId: 'G-TESTBUY',
  };
  const nativePaymentId = crypto.randomUUID();
  const input: Ga4PurchaseInput = {
    payment: {
      scope,
      nativePaymentId,
      kind: 'token_pack',
      state: 'settled',
      receipt: {
        reference: 'synthetic',
        amountCents: 900,
        currency: 'usd',
        paidAt: now,
      },
      taxCents: 0,
      shippingCents: 0,
    },
    currentAnalyticsConsent: 'granted',
    attribution: {
      scope,
      nativePaymentId,
      analyticsConsent: 'granted',
      capturedAt: new Date(now.getTime() - 1000),
      clientId: '123.456',
      sessionId: String(now.getTime() / 1000 - 2),
    },
  };
  const prepared = prepareGa4Purchase(input, now);
  if (prepared.status !== 'prepared')
    throw new Error('Missing synthetic payload');
  return {
    measurementId: prepared.measurementId,
    payload: prepared.measurementPayload,
  };
}

it('uses the selected Google endpoint and reports HTTP receipt without logging credentials', async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(null, { status: 204 }));
  const resolver = vi.fn().mockResolvedValue('synthetic-secret');
  const transport = createGa4PurchaseTransport(resolver, 'eu', send);
  const signal = new AbortController().signal;
  const event = request();
  expect(await transport(event, signal)).toBe('submitted');
  expect(resolver).toHaveBeenCalledExactlyOnceWith(event.measurementId);
  const [url, options] = send.mock.calls[0] ?? [];
  expect(url).toBeInstanceOf(URL);
  expect(String(url)).toBe(
    'https://region1.google-analytics.com/mp/collect?measurement_id=G-TESTBUY&api_secret=synthetic-secret'
  );
  expect(options).toMatchObject({
    method: 'POST',
    redirect: 'error',
    signal,
    body: JSON.stringify(event.payload),
  });
});

it('reports one HTTP rejection and never retries it', async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(null, { status: 500 }));
  const transport = createGa4PurchaseTransport(
    async () => 'synthetic-secret',
    'global',
    send
  );
  expect(await transport(request(), new AbortController().signal)).toBe(
    'rejected'
  );
  expect(send).toHaveBeenCalledTimes(1);
});

it('keeps the request local when credentials are absent or the attempt is cancelled', async () => {
  const send = vi.fn<typeof fetch>();
  expect(
    await createGa4PurchaseTransport(
      async () => null,
      'global',
      send
    )(request(), new AbortController().signal)
  ).toBe('rejected');
  const controller = new AbortController();
  controller.abort();
  await expect(
    createGa4PurchaseTransport(
      async () => 'synthetic-secret',
      'global',
      send
    )(request(), controller.signal)
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(send).not.toHaveBeenCalled();
});

it('discards network errors that may contain the secret URL', async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockRejectedValue(
      new Error('request failed with api_secret=synthetic-secret')
    );
  const transport = createGa4PurchaseTransport(
    async () => 'synthetic-secret',
    'global',
    send
  );
  await expect(
    transport(request(), new AbortController().signal)
  ).rejects.toThrow(/^Purchase measurement transport outcome unavailable$/);
  expect(send).toHaveBeenCalledTimes(1);
});
