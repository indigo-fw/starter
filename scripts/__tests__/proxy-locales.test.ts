// @vitest-environment node
import { config, proxy } from '../../src/proxy';
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { setRegisteredSites } from '@/core/lib/site/registry';

const m = vi.hoisted(() => ({
  session: vi.fn(),
  cookie: vi.fn(),
  verify: vi.fn(),
}));
vi.mock('better-auth/cookies', () => ({ getSessionCookie: m.cookie }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: m.session } } }));
vi.mock('@/lib/email-verification', () => ({
  isEmailVerificationRequired: m.verify,
}));
vi.mock('@/core/lib/api/edge-rate-limit', () => ({
  edgeRateLimit: async () => true,
}));
// Project rules have their own tests, see project-proxy.test.ts.
vi.mock('@/config/proxy', () => ({ projectProxy: {} }));
vi.mock('@/config/site', () => ({ siteConfig: { localeAutoDetect: false } }));
const origin = 'https://brand.test';
function send(path: string, cookie = 'de', host = 'brand.test') {
  return proxy(
    new NextRequest(origin + path, {
      headers: {
        host,
        cookie: 'preferred_locale=' + cookie,
        'x-locale': 'spoof',
        'x-indigo-site': 'other',
      },
    })
  );
}
beforeEach(() => {
  setRegisteredSites([{ id: 'brand', name: 'Test', origins: [origin] }]);
  m.session.mockReset().mockResolvedValue(null);
  m.cookie.mockReset().mockReturnValue(null);
  m.verify.mockReset().mockReturnValue(false);
});
afterEach(() => setRegisteredSites(null));
it.each([
  ['/DE/video-generator', '/de/video-generator'],
  ['/Fr/CaseSensitive', '/fr/CaseSensitive'],
  ['/EN/pricing', '/en/pricing'],
  ['/DE', '/de'],
])(
  'normalizes only the supported locale of %s before consulting preferences',
  async (path, expected) => {
    const query = '?ref=MixedCase&utm_medium=affiliate';
    const res = await send(path + query, 'es');
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe(origin + expected + query);
    const result = await send(expected + query, 'es');
    expect(result.status).toBe(200);
    expect(result.headers.get('x-locale')).toBe(expected.slice(1, 3));
    expect(result.headers.get('x-middleware-request-x-indigo-site')).toBe(
      'brand'
    );
    expect(result.headers.get('x-middleware-request-x-search')).toBe(query);
    // The stored Spanish stays. Only a visitor without a choice gets the language of the link.
    expect(result.cookies.get('preferred_locale')).toBeUndefined();
    expect(m.session).not.toHaveBeenCalled();
  }
);
it('remembers the language of a link only for a visitor without a choice', async () => {
  const open = async (cookie: string) =>
    (
      await proxy(
        new NextRequest(origin + '/fr/pricing', {
          headers: { host: new URL(origin).host, cookie },
        })
      )
    ).cookies.get('preferred_locale')?.value;
  expect(await open('')).toBe('fr');
  expect(await open('preferred_locale=xx')).toBe('fr');
  expect(await open('preferred_locale=es')).toBeUndefined();
  m.cookie.mockReturnValue('token');
  try {
    m.session.mockResolvedValue({ user: { email: 'member@example.test' } });
    expect(await open('')).toBeUndefined();
    m.session.mockResolvedValue({ user: { email: 'x@anonymous.local' } });
    expect(await open('')).toBe('fr');
  } finally {
    m.cookie.mockReset();
    m.session.mockReset();
  }
});
it('does not case-fold an unknown path or rewrite a localized API or dashboard alias', async () => {
  expect((await send('/XX/foo')).headers.get('location')).toBe(
    origin + '/de/XX/foo'
  );
  for (const path of [
    '/de/api/auth/sign-in/email',
    '/DE/api/trpc/x',
    '/fr/dashboard/users',
  ]) {
    const res = await send(path);
    expect(res.status).toBe(404);
    expect(res.headers.has('x-middleware-rewrite')).toBe(false);
  }
});
it.each([
  '/sitemap.xml',
  '/sitemap/explore.xml',
  '/sitemap/category-pages.xml',
  '/sitemap/authors.xml',
  '/sitemap/cms-pages.xml',
  '/sitemap/static.xml',
  '/sitemap/cms-blog.xml',
  '/sitemap/cms-roleplay.xml',
  '/robots.txt',
  '/images/hero/cover-horizontal.webp',
  '/images/logo/site.svg',
  '/assets/video/others/guide-min.mp4',
  '/assets/audio/samples/voice-1.mp3',
  '/assets/images/tutorial/guide.png',
  '/images/logo/badge.gif',
  '/site.webmanifest',
  '/icon.svg',
  '/icon-192.png',
  '/icon-512.png',
])(
  'checks the host on %s and ignores locale cookies and session language',
  async (path) => {
    expect(unstable_doesMiddlewareMatch({ config, url: origin + path })).toBe(
      true
    );
    m.cookie.mockReturnValue('synthetic');
    for (const cookie of ['de', '']) {
      const res = await send(path, cookie);
      expect(res.status).toBe(200);
      expect(res.headers.has('location')).toBe(false);
      expect(res.headers.has('x-middleware-rewrite')).toBe(false);
      expect(res.headers.get('x-middleware-request-x-indigo-site')).toBe(
        'brand'
      );
      expect(res.headers.get('x-middleware-request-x-locale')).toBeNull();
      expect(res.headers.has('set-cookie')).toBe(false);
    }
    expect(m.session).not.toHaveBeenCalled();
    expect((await send(path, 'de', 'unknown.test')).status).toBe(421);
    expect((await send('/DE' + path)).headers.get('location')).toBe(
      origin + path
    );
  }
);
it('serves the root worker directly with CSP and no session lookup', async () => {
  m.cookie.mockReturnValue('synthetic');
  m.session.mockResolvedValue({ user: { lang: 'de' } });
  for (const cookie of ['', 'de']) {
    const res = await send('/sw.js?v=3', cookie);
    expect(res.status).toBe(200);
    expect(res.headers.has('location')).toBe(false);
    expect(res.headers.has('x-middleware-rewrite')).toBe(false);
    expect(res.headers.has('set-cookie')).toBe(false);
    expect(res.headers.get('x-middleware-request-x-indigo-site')).toBe('brand');
    expect(res.headers.has('x-middleware-request-x-locale')).toBe(false);
    expect(res.headers.has('x-middleware-request-x-search')).toBe(false);
    expect(res.headers.get('content-security-policy')).toContain("'nonce-");
  }
  expect(m.session).not.toHaveBeenCalled();
  expect((await send('/sw.js', 'de', 'unknown.test')).status).toBe(421);
  expect((await send('/DE/sw.js?v=3')).headers.get('location')).toBe(
    origin + '/sw.js?v=3'
  );
});
it('retains the normal page checks for sitemap lookalikes', async () => {
  expect(
    (await send('/sitemap/explore.xml/more')).headers.get('location')
  ).toBe(origin + '/de/sitemap/explore.xml/more');
});
it('keeps the localized account destination but omits sensitive query fields on login', async () => {
  const response = await send('/de/account/security?token=private');
  expect(response.headers.get('location')).toBe(
    origin + '/de/login?callbackUrl=%2Fde%2Faccount%2Fsecurity'
  );
  expect((await send('/de/verify-email')).headers.get('location')).toBe(
    origin + '/de/login'
  );
  expect(m.session).not.toHaveBeenCalled();
});
it('checks real session validity and email verification before a localized account rewrite', async () => {
  m.cookie.mockReturnValue('expired');
  expect((await send('/de/account')).headers.get('location')).toBe(
    origin + '/de/login?callbackUrl=%2Fde%2Faccount'
  );
  m.session.mockResolvedValue({
    user: { emailVerified: false, createdAt: '2024-01-01' },
  });
  m.verify.mockReturnValue(true);
  expect((await send('/de/account')).headers.get('location')).toBe(
    origin + '/de/verify-email'
  );
  m.verify.mockReturnValue(false);
  const allowed = await send('/de/account');
  expect(allowed.headers.get('x-middleware-rewrite')).toBe(origin + '/account');
  expect(allowed.headers.get('x-middleware-request-x-nonce')).toBeTruthy();
  expect(m.session).toHaveBeenCalledTimes(3);
});

it('does not make private or lookalike paths locale independent', async () => {
  for (const path of [
    '/images/demo.webp/more',
    '/assets/video/fake.mp4.js',
    '/assets/audio/voice.mp3.js',
    '/assets/audio/voice.mp3/extra',
    '/assets/audio/other.html',
    '/files/voice.mp3',
    '/assets/profile.webp',
    '/sw.js/other',
    '/sub/sw.js',
    '/site.webmanifest.js',
    '/icon-256.png',
    '/images/test.gif.html',
    '/files/demo.mp4',
  ]) {
    expect((await send(path)).headers.get('location')).toBe(
      origin + '/de' + path
    );
  }
  expect((await send('/account/files/demo.mp4')).headers.get('location')).toBe(
    origin + '/login?callbackUrl=%2Faccount%2Ffiles%2Fdemo.mp4'
  );
  expect((await send('/de/api/files/demo.mp4')).status).toBe(404);
  expect((await send('/de/api/files/voice.mp3')).status).toBe(404);
  expect((await send('/account/voice.mp3')).headers.get('location')).toBe(
    origin + '/login?callbackUrl=%2Faccount%2Fvoice.mp3'
  );
  expect((await send('/assets/video/demo.mp4?v=2')).status).toBe(200);
});
