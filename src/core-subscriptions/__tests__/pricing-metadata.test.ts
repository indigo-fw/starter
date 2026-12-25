import { beforeEach, expect, it, vi } from 'vitest';

import { generateMetadata } from '@/app/(public)/pricing/page';
import {
  clearCanonicalConfigs,
  setCanonicalConfig,
} from '@/core/lib/seo/canonical';
import { setRegisteredSites } from '@/core/lib/site/registry';

const readHost = vi.hoisted(() => vi.fn());
vi.mock('next/headers', () => ({ headers: readHost }));
const mocks = vi.hoisted(() => ({ override: vi.fn(), available: vi.fn() }));
vi.mock('@/config/canonical-init', () => ({}));
vi.mock('@/lib/locale-server', () => ({ getLocale: async () => 'de' }));
vi.mock('@/lib/translations-server', () => ({
  getServerTranslations: async () => (t: string) => t,
}));
vi.mock('@/core/lib/seo/page-locales', () => ({
  getPageCmsLocales: mocks.available,
}));
vi.mock('@/lib/cms-override', () => ({
  getPageCmsOverride: mocks.override,
}));
vi.mock('@/lib/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/constants')>()),
  LOCALES: ['en', 'de', 'fr'],
}));
beforeEach(() => {
  vi.resetAllMocks();
  clearCanonicalConfigs();
  setCanonicalConfig({
    siteUrl: 'https://test.invalid',
    defaultLocale: 'en',
    localePath: (path, lang) => (lang === 'en' ? path : '/' + lang + path),
  });
  mocks.override.mockResolvedValue({
    seo: { seoTitle: 'Authored', noindex: false },
  });
  mocks.available.mockResolvedValue(['de', 'en', 'xx']);
});

vi.mock('@/config/billing', () => ({}));
vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('@/components/Link', () => ({ Link: 'a' }));
vi.mock('@/components/public/TokenPackCard', () => ({
  TokenPackCard: () => null,
}));
vi.mock('@/core/components/pricing/PricingToggle', () => ({
  PricingToggle: () => null,
}));
vi.mock('@/core/components/pricing/FaqAccordion', () => ({
  FaqAccordion: () => null,
}));
it('gives pricing a localized canonical and makes no claim about unavailable languages', async () => {
  const meta = await generateMetadata();
  expect(meta.alternates).toEqual({
    canonical: 'https://test.invalid/de/pricing',
    languages: {
      de: 'https://test.invalid/de/pricing',
      en: 'https://test.invalid/pricing',
      'x-default': 'https://test.invalid/pricing',
    },
  });
  expect(meta.openGraph?.url).toBe('https://test.invalid/de/pricing');
  expect(meta.title).toBe('Authored');
  expect(mocks.available).toHaveBeenCalledWith('pricing');
  mocks.available.mockResolvedValue(['de', 'fr']);
  expect((await generateMetadata()).alternates?.languages).not.toHaveProperty(
    'x-default'
  );
  mocks.available.mockResolvedValue(['en', 'fr']);
  expect((await generateMetadata()).alternates?.languages).toBeUndefined();
});
it('respects noindex and does not invent translations on a read failure', async () => {
  mocks.override.mockResolvedValue({ seo: { noindex: true } });
  const meta = await generateMetadata();
  expect(meta.robots).toEqual({ index: false, follow: false });
  expect(meta.alternates?.languages).toBeUndefined();
  mocks.override.mockRejectedValue(new Error('offline'));
  expect((await generateMetadata()).alternates).toEqual({
    canonical: 'https://test.invalid/de/pricing',
  });
  expect(mocks.available).not.toHaveBeenCalled();
});

it('isolates fallback branding and canonical URLs across simultaneous sites', async () => {
  mocks.override.mockResolvedValue(null);
  setRegisteredSites([
    { id: 'first', name: 'First', origins: ['https://first.test'] },
    { id: 'second', name: 'Second', origins: ['https://second.test'] },
  ]);
  try {
    for (const host of ['first.test', 'second.test', 'unknown.test'])
      readHost.mockResolvedValueOnce(new Headers({ host }));
    const render = () => generateMetadata();
    const [one, two] = await Promise.all([render(), render()]);
    expect(one.title).toContain('First');
    expect(two.title).toContain('Second');
    expect(one.alternates?.canonical).toBe('https://first.test/de/pricing');
    expect(two.alternates?.canonical).toBe('https://second.test/de/pricing');
    expect(mocks.override).toHaveBeenCalledWith('pricing');
    await expect(render()).rejects.toThrow();
  } finally {
    setRegisteredSites(null);
    readHost.mockReset();
  }
});
