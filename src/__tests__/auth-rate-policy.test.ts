import { NextRequest } from 'next/server';
import { expect, it, vi } from 'vitest';

import {
  resetMemoryRateLimit,
  resetRedisAvailability,
} from '@/core/lib/api/edge-rate-limit';
import { proxy } from '@/proxy';

vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/core/lib/infra/redis', () => ({ getRequestRedis: () => null }));
it('keeps strict independent session, MFA and credential budgets, including method mismatches', async () => {
  resetMemoryRateLimit();
  resetRedisAvailability();
  const request = async (path: string, method = 'POST') =>
    (
      await proxy(
        new NextRequest('http://localhost/api/auth/' + path, {
          method,
          headers: { 'x-real-ip': '192.0.2.19' },
        })
      )
    ).status;
  for (let i = 0; i < 10; i++) {
    expect(await request('get-session', 'GET')).toBe(200);
    expect(await request('mfa')).toBe(200);
    expect(await request('sign-in/social')).toBe(200);
  }
  // Reading the session is no credential check: it stays open after the budgets below are spent.
  expect(await request('get-session', 'GET')).toBe(200);
  for (const [path, method] of [
    ['mfa', 'POST'],
    ['sign-in/email', 'POST'],
    ['get-session', 'POST'],
    ['mfa', 'GET'],
    ['reset-password', 'POST'],
  ]) {
    expect(await request(path, method)).toBe(429);
  }
  resetMemoryRateLimit();
  resetRedisAvailability();
});

it('passes the configured trusted client address to the password limiter without changing the original request', async () => {
  resetMemoryRateLimit();
  resetRedisAvailability();
  vi.stubEnv('TRUSTED_PROXY_HOPS', '2');
  try {
    for (const action of [
      'sign-in/email',
      'mfa',
      'get-session',
      'request-password-reset',
    ]) {
      const req = new NextRequest('http://localhost/api/auth/' + action, {
        method: action === 'get-session' ? 'GET' : 'POST',
        headers: { 'x-forwarded-for': '192.0.2.90, 192.0.2.21, 192.0.2.8' },
      });
      const result = await proxy(req);
      expect(result.status).toBe(200);
      expect(result.headers.get('x-middleware-request-x-forwarded-for')).toBe(
        '192.0.2.21'
      );
      expect(req.headers.get('x-forwarded-for')).toBe(
        '192.0.2.90, 192.0.2.21, 192.0.2.8'
      );
    }
  } finally {
    vi.unstubAllEnvs();
    resetMemoryRateLimit();
    resetRedisAvailability();
  }
});

it.each([
  ['sign-in/email', 5],
  ['request-password-reset', 3],
  ['reset-password', 5],
] as const)(
  'enforces the existing %s limit across concurrent requests while keeping the credential cap',
  async (path, maximum) => {
    resetMemoryRateLimit();
    resetRedisAvailability();
    const request = async (action: string, ip = '192.0.2.96') =>
      proxy(
        new NextRequest('http://localhost/api/auth/' + action, {
          method: 'POST',
          headers: { 'x-real-ip': ip },
        })
      );
    try {
      const responses = await Promise.all(
        Array.from({ length: maximum + 1 }, (_, i) =>
          request(path + '?request=' + i)
        )
      );
      expect(responses.filter((r) => r.status === 200)).toHaveLength(maximum);
      const denied = responses.filter((r) => r.status === 429);
      expect(denied).toHaveLength(1);
      expect(denied[0]?.headers.get('Retry-After')).toBe('60');
      expect(await denied[0]?.json()).toMatchObject({
        message: 'Too Many Requests',
      });
      expect((await request(path, '192.0.2.97')).status).toBe(200);
      for (let i = maximum + 1; i < 10; i++)
        expect((await request('sign-in/social')).status).toBe(200);
      expect((await request('sign-in/social')).status).toBe(429);
      expect((await request('mfa')).status).toBe(200);
    } finally {
      resetMemoryRateLimit();
      resetRedisAvailability();
    }
  }
);

it('lets one address open many pages a minute but keeps the public API at its old limit', async () => {
  resetMemoryRateLimit();
  resetRedisAvailability();
  const statuses = async (path: string, count: number) =>
    Promise.all(
      Array.from(
        { length: count },
        async () =>
          (
            await proxy(
              new NextRequest('http://localhost' + path, {
                headers: { 'x-real-ip': '192.0.2.120' },
              })
            )
          ).status
      )
    );
  try {
    const pages = await statuses('/api/trpc/chat.list', 1201);
    expect(pages.filter((s) => s === 429)).toHaveLength(1);
    const api = await statuses('/api/v1/posts', 61);
    expect(api.filter((s) => s === 429)).toHaveLength(1);
  } finally {
    resetMemoryRateLimit();
    resetRedisAvailability();
  }
});
