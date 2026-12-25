// @vitest-environment node
import { receiveCardPageReport as POST } from '../lib/inovio/card-page-report';
import { beforeEach, expect, it, vi } from 'vitest';

const log = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@/core/lib/infra/logger', () => ({ createLogger: () => log }));
beforeEach(() => vi.clearAllMocks());

let ip = 0;
const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(
    // A server behind a proxy sees its own internal address in the request URL.
    new Request('https://2a5c11c6c08c:3030/api/security/checkout-csp', {
      method: 'POST',
      headers: {
        'content-type': 'application/csp-report',
        host: 'site.example',
        'cf-connecting-ip': `192.0.2.${++ip}`,
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );
const report = (change = {}) => ({
  'csp-report': {
    'document-uri':
      'https://site.example/de/buy-checkout/card/secret?jwt=secret',
    'effective-directive': 'script-src-elem',
    'blocked-uri': 'https://bad.example/path?card=secret',
    referrer: 'https://site.example/secret',
    ...change,
  },
});

it('logs the directive and the blocked origin only', async () => {
  expect((await post(report())).status).toBe(204);
  expect(log.warn).toHaveBeenCalledWith(expect.any(String), {
    directive: 'script-src-elem',
    blocked: 'https://bad.example',
  });
  await post(report({ 'blocked-uri': 'inline' }));
  await post(report({ 'blocked-uri': 'data:secret' }));
  expect(log.warn.mock.calls.slice(1).map(([, data]) => data.blocked)).toEqual([
    'inline',
    'other',
  ]);
  expect(JSON.stringify(log.warn.mock.calls)).not.toContain('secret');
});
it('refuses other pages, other sites, broken and oversized reports', async () => {
  for (const body of [
    report({ 'document-uri': 'https://site.example/account' }),
    report({ 'document-uri': 'https://other.example/buy-checkout/card/x' }),
    report({ 'effective-directive': 'free text' }),
    '{',
    JSON.stringify(report({ referrer: 'x'.repeat(20_000) })),
  ])
    expect((await post(body)).status).toBe(400);
  expect((await post('{}', { 'content-type': 'text/plain' })).status).toBe(415);
  expect(
    (await post(report(), { 'sec-fetch-site': 'cross-site' })).status
  ).toBe(204);
  expect(log.warn).not.toHaveBeenCalled();
});
it('stops logging a flood from one address', async () => {
  for (let at = 0; at < 15; at++)
    expect(
      (await post(report(), { 'cf-connecting-ip': '198.51.100.7' })).status
    ).toBe(204);
  expect(log.warn).toHaveBeenCalledTimes(10);
});
