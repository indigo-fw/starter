import { fetchRpc, isRequestLimited } from '../request-limit';
import { createTRPCUntypedClient, httpBatchStreamLink } from '@trpc/client';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
});
it('retains the plain edge 429 for every read in a streamed batch', async () => {
  const request = vi.fn(
    async () => new Response('Too Many Requests', { status: 429 })
  );
  vi.stubGlobal('fetch', request);
  const client = createTRPCUntypedClient({
    links: [httpBatchStreamLink({ url: '/api/trpc', fetch: fetchRpc })],
  });
  const results = await Promise.allSettled([
    client.query('chat'),
    client.query('settings'),
  ]);
  expect(request).toHaveBeenCalledTimes(1);
  for (const result of results)
    expect(
      result.status === 'rejected' && isRequestLimited(result.reason)
    ).toBe(true);
});
it('leaves other responses and request options intact', async () => {
  const response = new Response('offline', { status: 503 });
  const request = vi.fn(async () => response);
  vi.stubGlobal('fetch', request);
  const init = {
    method: 'POST',
    body: 'synthetic',
    signal: new AbortController().signal,
  };
  expect(await fetchRpc('/api/trpc', init)).toBe(response);
  expect(request).toHaveBeenCalledWith('/api/trpc', init);
  expect(response.bodyUsed).toBe(false);
});
it('recognizes procedure limits without guessing from an error message', () => {
  expect(isRequestLimited({ data: { code: 'TOO_MANY_REQUESTS' } })).toBe(true);
  for (const error of [
    null,
    new Error('429'),
    { data: { code: 'FORBIDDEN' } },
    { meta: { response: new Response(null, { status: 403 }) } },
  ])
    expect(isRequestLimited(error)).toBe(false);
});
