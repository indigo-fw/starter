import BlogListPage, { generateMetadata } from '../blog/page';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

import {
  clearCanonicalConfigs,
  setCanonicalConfig,
} from '@/core/lib/seo/canonical';
import { setRegisteredSites } from '@/core/lib/site/registry';

const readHost = vi.hoisted(() => vi.fn());
vi.mock('next/headers', () => ({ headers: readHost }));
const mocks = vi.hoisted(() => ({
  override: vi.fn(),
  available: vi.fn(),
  list: vi.fn(),
}));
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

vi.mock('@/lib/trpc/server', () => ({
  serverTRPC: async () => ({ cms: { listPublished: mocks.list } }),
}));
vi.mock('@/components/Link', () => ({
  Link: ({ href }: { href: unknown }) => <span>{JSON.stringify(href)}</span>,
}));
vi.mock('@/core/components/PostCard', () => ({ PostCard: () => null }));
vi.mock('@/components/CmsSlotContent', () => ({ CmsSlotContent: () => null }));
vi.mock('@/components/public/BlogSidebar', () => ({ BlogSidebar: () => null }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw Error('not found');
  },
}));
const params = (page?: string | string[]) => ({
  searchParams: Promise.resolve({ page }),
});
it('keeps the first canonical clean and limits its translated links to published overrides', async () => {
  for (const page of [undefined, '', '1']) {
    const meta = await generateMetadata(params(page));
    expect(meta.alternates).toEqual({
      canonical: 'https://test.invalid/de/blog',
      languages: {
        en: 'https://test.invalid/blog',
        de: 'https://test.invalid/de/blog',
        'x-default': 'https://test.invalid/blog',
      },
    });
  }
});
it('uses the specific page for canonical and social links without claiming translated results', async () => {
  const meta = await generateMetadata(params('2'));
  expect(meta.alternates).toEqual({
    canonical: 'https://test.invalid/de/blog?page=2',
  });
  expect(meta.openGraph?.url).toBe('https://test.invalid/de/blog?page=2');
  expect(mocks.available).not.toHaveBeenCalled();
  mocks.list.mockResolvedValue({
    totalPages: 3,
    results: [{ id: 'p', slug: 'article' }],
  });
  const html = renderToStaticMarkup(await BlogListPage(params('2')));
  expect(mocks.list).toHaveBeenCalledWith(
    expect.objectContaining({ lang: 'de', page: 2 })
  );
  expect(html).toContain('{&quot;pathname&quot;:&quot;/blog&quot;}');
  expect(html).toContain('&quot;page&quot;:&quot;3&quot;');
});
it('keeps a noindex override across pages', async () => {
  mocks.override.mockResolvedValue({ seo: { noindex: true } });
  for (const page of ['1', '2']) {
    const meta = await generateMetadata(params(page));
    expect(meta.robots).toEqual({ index: false, follow: false });
    expect(meta.alternates?.languages).toBeUndefined();
  }
});
it('refuses malformed, repeated and excessive page numbers before querying', async () => {
  for (const raw of ['2abc', '0', '-1', '1.1', '100001', ['2', '3']]) {
    await expect(generateMetadata(params(raw))).rejects.toThrow('not found');
    await expect(BlogListPage(params(raw))).rejects.toThrow('not found');
  }
  expect(mocks.list).not.toHaveBeenCalled();
});
it('distinguishes a nonexistent page from a temporary read failure', async () => {
  mocks.list.mockResolvedValue({ totalPages: 1, results: [] });
  await expect(BlogListPage(params('2'))).rejects.toThrow('not found');
  mocks.list.mockRejectedValue(new Error('offline'));
  await expect(BlogListPage(params('2'))).rejects.toThrow('offline');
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
    const render = () => generateMetadata(params('1'));
    const [one, two] = await Promise.all([render(), render()]);
    expect(one.title).toContain('First');
    expect(two.title).toContain('Second');
    expect(one.alternates?.canonical).toBe('https://first.test/de/blog');
    expect(two.alternates?.canonical).toBe('https://second.test/de/blog');
    expect(mocks.override).toHaveBeenCalledWith('blog');
    await expect(render()).rejects.toThrow();
  } finally {
    setRegisteredSites(null);
    readHost.mockReset();
  }
});
