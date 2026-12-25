// @vitest-environment node
import { proxy } from '../../src/proxy';
import { NextRequest, NextResponse } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { ProjectProxy } from '@/core/lib/site/project-proxy';
import { setRegisteredSites } from '@/core/lib/site/registry';

const m = vi.hoisted(() => ({
  session: vi.fn(),
  cookie: vi.fn(),
  allowed: vi.fn(),
  verify: vi.fn(),
  project: {} as Record<string, unknown>,
}));
vi.mock('better-auth/cookies', () => ({ getSessionCookie: m.cookie }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: m.session } } }));
vi.mock('@/lib/email-verification', () => ({
  isEmailVerificationRequired: m.verify,
}));
vi.mock('@/core/lib/api/edge-rate-limit', () => ({
  edgeRateLimit: m.allowed,
}));
vi.mock('@/config/site', () => ({ siteConfig: { localeAutoDetect: false } }));
vi.mock('@/config/proxy', () => ({ projectProxy: m.project }));

const origin = 'https://brand.test';
const handle = vi.fn<NonNullable<ProjectProxy['handle']>>();
const project = (rules: ProjectProxy) => Object.assign(m.project, rules);
function send(path: string, cookie = '', host = 'brand.test') {
  return proxy(new NextRequest(origin + path, { headers: { host, cookie } }));
}
beforeEach(() => {
  setRegisteredSites([{ id: 'brand', name: 'Test', origins: [origin] }]);
  for (const key of Object.keys(m.project)) delete m.project[key];
  m.session.mockReset().mockResolvedValue(null);
  m.cookie.mockReset().mockReturnValue(null);
  m.allowed.mockReset().mockResolvedValue(true);
  m.verify.mockReset().mockReturnValue(false);
  handle.mockReset().mockImplementation(async () => ({
    response: new NextResponse('project', { status: 200 }),
  }));
});
afterEach(() => setRegisteredSites(null));

it('never lets a project answer before the host check, the limits or the sign-in gates', async () => {
  // Rules that try to claim everything.
  project({ handle, publicFiles: [/^\/.*$/], isHidden: () => true });
  const expected: [string, number, string | null, string?][] = [
    ['/pricing', 421, null, 'unknown.test'],
    ['/api/health2', 421, null, 'unknown.test'],
    ['/api/files/private.webp', 200, null],
    ['/de/api/files/private.webp', 404, null],
    ['/de/dashboard/users', 404, null],
    ['/dashboard/users', 307, '/dashboard/login'],
    ['/account', 307, '/login?callbackUrl=%2Faccount'],
    [
      '/de/account/photo.webp',
      307,
      '/de/login?callbackUrl=%2Fde%2Faccount%2Fphoto.webp',
    ],
  ];
  for (const [path, status, location, host] of expected) {
    const response = await send(path, '', host);
    expect(response.status, path).toBe(status);
    expect(response.headers.get('location'), path).toBe(
      location && origin + location
    );
    expect(await response.text()).not.toBe('project');
  }
  m.allowed.mockResolvedValue(false);
  for (const path of ['/api/trpc/x', '/api/v1/x', '/api/auth/get-session'])
    expect((await send(path)).status, path).toBe(429);
  m.cookie.mockReturnValue('token');
  m.session.mockResolvedValue({ user: { emailVerified: false } });
  m.verify.mockReturnValue(true);
  expect((await send('/account')).headers.get('location')).toBe(
    origin + '/verify-email'
  );
  expect(handle).not.toHaveBeenCalled();
});
it('gives a handler the path, the language and one shared session lookup', async () => {
  project({ handle });
  m.cookie.mockReturnValue('token');
  m.session.mockResolvedValue({ user: { lang: 'fr' } });
  handle.mockImplementation(async ({ session }) => {
    await session();
    return null;
  });
  await send('/old/page?x=1');
  expect(handle.mock.calls[0]![0]).toMatchObject({
    path: '/old/page',
    urlLocale: undefined,
    locale: 'fr',
  });
  expect(m.session).toHaveBeenCalledTimes(1);
  await send('/DE/old/page', 'preferred_locale=es');
  expect(handle.mock.calls[1]![0]).toMatchObject({
    path: '/old/page',
    urlLocale: 'de',
    locale: 'de',
  });
  await send('/old/page', 'preferred_locale=xx');
  expect(handle.mock.calls[2]![0].locale).toBe('fr');
});
it('ends the request with the answer of a handler and leaks no cookie copy', async () => {
  project({ handle });
  handle.mockImplementation(async () => {
    const response = NextResponse.redirect(origin + '/new');
    response.cookies.set('code', 'PRIVATE');
    return { response };
  });
  const response = await send('/de/old');
  expect(response.headers.get('location')).toBe(origin + '/new');
  expect(response.headers.get('x-middleware-set-cookie')).toBeNull();
  expect(response.cookies.get('code')?.value).toBe('PRIVATE');
  // The redirect keeps the language of the link for a visitor without a choice.
  expect(response.cookies.get('preferred_locale')?.value).toBe('de');
  expect(
    (await send('/de/old', 'preferred_locale=fr')).cookies.get(
      'preferred_locale'
    )
  ).toBeUndefined();
  handle.mockImplementation(async () => ({
    response: new NextResponse(null, { status: 404 }),
  }));
  expect((await send('/de/old')).headers.has('set-cookie')).toBe(false);
});
it('keeps a private query out of redirects and headers of a page', async () => {
  const headers = { 'Referrer-Policy': 'no-referrer' };
  project({
    handle: async () => ({ page: { headers, hideQuery: true } }),
  });
  for (const [path, cookie, location] of [
    ['/review?code=PRIVATE', '', null],
    ['/de/review?code=PRIVATE', '', null],
    ['/DE/review?code=PRIVATE', '', '/de/review'],
    ['/review?code=PRIVATE', 'preferred_locale=de', '/de/review'],
  ] as const) {
    const response = await send(path, cookie);
    expect(response.headers.get('location')).toBe(
      location && origin + location
    );
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('x-middleware-request-x-search')).toBeNull();
  }
  project({ handle: async () => null });
  expect(
    (await send('/review?a=1')).headers.get('x-middleware-request-x-search')
  ).toBe('?a=1');
});
it('adds hosts to the policy and lets one page have its own', async () => {
  const policy = async (path: string) =>
    (await send(path)).headers.get('content-security-policy') ?? '';
  const plain = await policy('/pricing');
  expect(plain).toContain("media-src 'self';");
  expect(plain).not.toContain('cdn.test');
  project({
    cspSources: { 'media-src': 'https://cdn.test', 'script-src': '' },
    pagePolicy: (path, nonce) =>
      path === '/card' ? `default-src 'nonce-${nonce}'` : null,
  });
  expect(await policy('/pricing')).toContain(
    "media-src 'self' https://cdn.test;"
  );
  for (const path of ['/card', '/de/card']) {
    const response = await send(path);
    expect(response.headers.get('content-security-policy')).toBe(
      `default-src 'nonce-${response.headers.get('x-nonce')}'`
    );
  }
  m.cookie.mockReturnValue('token');
  expect(await policy('/dashboard/card')).toContain("default-src 'self'");
});
it('serves project files without a language and hides pages the project does not offer', async () => {
  project({
    publicFiles: [/^\/verify\.xml$/],
    isHidden: (path) => path === '/store',
  });
  const file = await send('/verify.xml', 'preferred_locale=de');
  expect(file.status).toBe(200);
  expect(file.headers.has('location')).toBe(false);
  expect((await send('/de/verify.xml')).headers.get('location')).toBe(
    origin + '/verify.xml'
  );
  expect(
    (await send('/other.xml', 'preferred_locale=de')).headers.get('location')
  ).toBe(origin + '/de/other.xml');
  for (const path of ['/store', '/de/store'])
    expect((await send(path)).headers.get('x-middleware-rewrite')).toBe(
      origin + '/not-available/page'
    );
  expect((await send('/stores')).headers.has('x-middleware-rewrite')).toBe(
    false
  );
});
