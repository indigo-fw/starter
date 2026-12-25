import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';

import { setRegisteredSites } from '@/core/lib/site/registry';
import { proxy } from '@/proxy';

vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: vi.fn().mockResolvedValue(null) } },
}));
vi.mock('@/core/lib/api/edge-rate-limit', () => ({
  edgeRateLimit: vi.fn().mockResolvedValue(true),
}));
vi.mock('@/config/site', () => ({ siteConfig: { localeAutoDetect: false } }));
afterEach(() => setRegisteredSites(null));
it.each([
  ['/de/image-generator?recreate=id86_of11', 'de', '?recreate=id86_of11'],
  ['/en/image-generator?recreate=id86_of11', 'en', '?recreate=id86_of11'],
  ['/image-generator?recreate=id86_of11', 'en', '?recreate=id86_of11'],
  ['/de/reset-password?token=synthetic', 'de', '?token=synthetic'],
  ['/email/unsubscribe?token=synthetic', 'en', '?token=synthetic'],
  ['/de/blog', 'de', ''],
  ['/en/blog', 'en', ''],
  ['/blog', 'en', ''],
])(
  'forwards trusted page locale/search into server rendering for %s',
  async (path, locale, search) => {
    const response = await proxy(
      new NextRequest('http://synthetic.test' + path, {
        headers: {
          host: 'synthetic.test',
          'x-locale': 'spoofed',
          'x-search': '?spoofed=1',
        },
      })
    );
    expect(response.headers.get('x-locale')).toBe(locale);
    expect(response.headers.get('x-search')).toBeNull();
    expect(response.headers.get('x-middleware-request-x-locale')).toBe(locale);
    expect(response.headers.get('x-middleware-request-x-search')).toBe(search);
    const overridden = response.headers
      .get('x-middleware-override-headers')
      ?.split(',');
    expect(overridden).toContain('x-locale');
    expect(overridden).toContain('x-search');
  }
);
it('preserves registered host resolution and stripped spoofed scope alongside page locale', async () => {
  setRegisteredSites([
    { id: 'own', name: 'Synthetic site', origins: ['http://synthetic.test'] },
  ]);
  const response = await proxy(
    new NextRequest('http://synthetic.test/de/image-generator?recreate=id86', {
      headers: {
        host: 'synthetic.test',
        'x-indigo-site': 'foreign',
        'x-site-id': 'foreign',
        'x-site-schema': 'foreign',
      },
    })
  );
  expect(response.headers.get('x-middleware-request-x-indigo-site')).toBe(
    'own'
  );
  expect(response.headers.get('x-middleware-request-x-site-id')).toBeNull();
  expect(response.headers.get('x-middleware-request-x-site-schema')).toBeNull();
  expect(response.headers.get('x-middleware-request-x-locale')).toBe('de');
});
