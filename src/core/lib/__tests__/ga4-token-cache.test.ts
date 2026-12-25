// @vitest-environment node
import { generateKeyPairSync, webcrypto } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/server/db/schema', () => ({ cmsOptions: {} }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

it('binds report tokens to the exact credentials through reuse, rotation and failed exchange', async () => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  vi.stubGlobal('crypto', webcrypto);
  const reportTokens: { property: string; token: string | null }[] = [];
  let exchanges = 0;
  let failExchange = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      if (input === 'https://oauth2.googleapis.com/token') {
        exchanges++;
        return failExchange
          ? new Response('', { status: 401 })
          : Response.json({
              access_token: `token-${exchanges}`,
              expires_in: 3600,
            });
      }
      const match =
        /^https:\/\/analyticsdata\.googleapis\.com\/v1beta\/properties\/([12]):runReport$/.exec(
          input
        );
      if (!match) throw new Error('Unexpected mock request');
      reportTokens.push({
        property: match[1] ?? '',
        token: new Headers(init.headers).get('Authorization'),
      });
      return Response.json({
        rows: [{ metricValues: [{ value: '12' }, { value: '3' }] }],
      });
    })
  );
  const credentials = (email: string, keyId: string) =>
    JSON.stringify({
      client_email: email,
      private_key_id: keyId,
      private_key: privateKey,
    });
  const first = credentials('one@example.invalid', 'first');
  const second = credentials('two@example.invalid', 'second');
  const rotated = credentials('two@example.invalid', 'rotated');
  const { runGA4Report } = await import('../analytics/ga4');
  const report = (serviceAccountJson: string, propertyId: string) =>
    runGA4Report({ serviceAccountJson, propertyId }, 7);

  expect((await report(first, '1')).totalPageViews).toBe(12);
  await report(first, '2');
  expect(exchanges).toBe(1);
  expect(reportTokens.splice(0)).toEqual([
    ...Array.from({ length: 3 }, () => ({
      property: '1',
      token: 'Bearer token-1',
    })),
    ...Array.from({ length: 3 }, () => ({
      property: '2',
      token: 'Bearer token-1',
    })),
  ]);

  await report(second, '2');
  await report(rotated, '2');
  expect(exchanges).toBe(3);
  expect(reportTokens.splice(0).map((row) => row.token)).toEqual([
    'Bearer token-2',
    'Bearer token-2',
    'Bearer token-2',
    'Bearer token-3',
    'Bearer token-3',
    'Bearer token-3',
  ]);

  failExchange = true;
  await expect(report(first, '1')).rejects.toThrow(
    'Token exchange failed: 401'
  );
  expect(reportTokens).toHaveLength(0);
  failExchange = false;
  await report(rotated, '2');
  expect(exchanges).toBe(4);
  expect(reportTokens.splice(0).map((row) => row.token)).toEqual(
    Array(3).fill('Bearer token-3')
  );
  await report(first, '1');
  expect(exchanges).toBe(5);
  expect(reportTokens.map((row) => row.token)).toEqual(
    Array(3).fill('Bearer token-5')
  );
});
