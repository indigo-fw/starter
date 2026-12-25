// @vitest-environment node
import { proxy } from '../../src/proxy';
import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('better-auth/cookies', () => ({ getSessionCookie: () => null }));
vi.mock('@/config/site', () => ({ siteConfig: { localeAutoDetect: false } }));
vi.mock('@/core/lib/api/client-ip', () => ({ getClientIp: () => '127.0.0.1' }));
vi.mock('@/core/lib/api/edge-rate-limit', () => ({
  edgeRateLimit: async () => true,
}));
vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: async () => null } },
}));
vi.mock('@/lib/constants', () => ({
  DEFAULT_LOCALE: 'en',
  LOCALES: ['en', 'de'],
}));
vi.mock('@/lib/email-verification', () => ({
  isEmailVerificationRequired: () => false,
}));

afterEach(() => vi.unstubAllEnvs());

it.each(['production', 'test', undefined])(
  'does not enable script eval outside development (%s)',
  async (environment) => {
    vi.stubEnv('NODE_ENV', environment);
    const response = await proxy(new NextRequest('http://localhost/pricing'));
    const policy = response.headers.get('content-security-policy');
    expect(policy).toBeTruthy();
    const scriptPolicy = policy
      ?.split(';')
      .find((part) => part.trim().startsWith('script-src'));
    expect(scriptPolicy).toContain("'nonce-");
    expect(scriptPolicy).not.toContain("'unsafe-eval'");
    expect(scriptPolicy).not.toContain("'unsafe-inline'");
    expect(policy).toContain("frame-ancestors 'none'");
  }
);

it('allows development stack reconstruction while retaining inline nonce protection', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  const response = await proxy(new NextRequest('http://localhost/pricing'));
  const scriptPolicy = response.headers
    .get('content-security-policy')
    ?.split(';')
    .find((part) => part.trim().startsWith('script-src'));
  expect(scriptPolicy).toContain("'unsafe-eval'");
  expect(scriptPolicy).toContain("'nonce-");
  expect(scriptPolicy).not.toContain("'unsafe-inline'");
});

it('uses fresh server nonces instead of incoming headers for each page', async () => {
  const request = () =>
    new NextRequest('http://localhost/pricing', {
      headers: {
        'x-nonce': 'untrusted',
        'content-security-policy': "script-src 'unsafe-inline'",
      },
    });
  const first = await proxy(request());
  const second = await proxy(request());
  const nonce = first.headers.get('x-nonce');
  expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  expect(nonce).not.toBe('untrusted');
  expect(second.headers.get('x-nonce')).not.toBe(nonce);
  expect(first.headers.get('content-security-policy')).toContain(
    "'nonce-" + nonce + "'"
  );
  expect(first.headers.get('x-middleware-request-x-nonce')).toBe(nonce);
  expect(
    first.headers.get('x-middleware-request-content-security-policy')
  ).toBe(first.headers.get('content-security-policy'));
});

it('preserves locale rewriting and its preference cookie with CSP', async () => {
  const response = await proxy(new NextRequest('http://localhost/de/pricing'));
  expect(response.headers.get('x-middleware-rewrite')).toBe(
    'http://localhost/pricing'
  );
  expect(response.headers.get('x-locale')).toBe('de');
  expect(response.cookies.get('preferred_locale')?.value).toBe('de');
  expect(response.headers.get('content-security-policy')).toContain("'nonce-");
  expect(response.headers.get('x-middleware-request-x-nonce')).toBe(
    response.headers.get('x-nonce')
  );
});
