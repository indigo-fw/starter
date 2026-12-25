import type { PurchaseDeliveryTransport } from './purchase-delivery';
import { z } from 'zod';

import { assertServerRuntime } from '@/core/lib/module/server-runtime';

assertServerRuntime();

/** Explicit server configuration supplies secrets. No request is sent at construction. */
export function createGa4PurchaseTransport(
  resolveSecret: (measurementId: string) => Promise<string | null>,
  region: 'global' | 'eu',
  send: typeof fetch = fetch
): PurchaseDeliveryTransport {
  const endpoint =
    region === 'eu'
      ? 'https://region1.google-analytics.com/mp/collect'
      : 'https://www.google-analytics.com/mp/collect';
  return async ({ measurementId, payload }, signal) => {
    const stream = z
      .string()
      .regex(/^G-[A-Z0-9]{4,20}$/)
      .parse(measurementId);
    const secret = z
      .string()
      .min(1)
      .max(256)
      .safeParse(await resolveSecret(stream));
    if (!secret.success) return 'rejected';
    signal.throwIfAborted();
    const url = new URL(endpoint);
    url.searchParams.set('measurement_id', stream);
    url.searchParams.set('api_secret', secret.data);
    try {
      const response = await send(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        cache: 'no-store',
        signal,
      });
      void response.body?.cancel().catch(() => {});
      return response.ok ? 'submitted' : 'rejected';
    } catch {
      // Fetch errors can contain the URL and its secret. Report a fixed outcome to the worker.
      throw new Error('Purchase measurement transport outcome unavailable');
    }
  };
}
