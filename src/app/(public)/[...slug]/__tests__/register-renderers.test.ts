import { isValidElement } from 'react';

import { createPostContentRenderer } from '../post-renderer';
import '../register-renderers';
import { getContentRenderer } from '../renderer-registry';
import { beforeEach, expect, it, vi } from 'vitest';

import { CONTENT_TYPES } from '@/config/cms';
import {
  clearCanonicalConfigs,
  setCanonicalConfig,
} from '@/core/lib/seo/canonical';

const mock = vi.hoisted(() => ({
  record: {
    id: 'synthetic-record',
    title: 'Synthetic authored title',
    seoTitle: 'Synthetic authored SEO',
    metaDescription: 'Synthetic description',
    noindex: false,
    isFallback: false,
  },
  post: vi.fn(),
  category: vi.fn(),
  portfolio: vi.fn(),
  showcase: vi.fn(),
  readPost: vi.fn(),
  byline: vi.fn(),
}));
vi.mock('../byline', () => ({ publishedByline: mock.byline }));
vi.mock('@/config/canonical-init', () => ({}));
vi.mock('../data', () => ({
  getCachedPost: (...args: unknown[]) => mock.readPost(...args),
  getCachedCategory: async () => mock.record,
  getCachedPortfolio: async () => mock.record,
  getCachedShowcase: async () => mock.record,
  getCachedTag: async () => ({ ...mock.record, name: 'Synthetic tag' }),
}));
vi.mock('../renderers/PostDetail', () => ({ PostDetail: () => null }));
vi.mock('../queries', () => ({
  getPostTranslationSiblings: (...args: unknown[]) => mock.post(...args),
  getCategoryTranslationSiblings: (...args: unknown[]) =>
    mock.category(...args),
  getPortfolioTranslationSiblings: (...args: unknown[]) =>
    mock.portfolio(...args),
  getShowcaseTranslationSiblings: (...args: unknown[]) =>
    mock.showcase(...args),
}));

beforeEach(() => {
  mock.byline.mockReset().mockResolvedValue([]);
  mock.record.noindex = false;
  mock.record.isFallback = false;
  mock.readPost.mockReset().mockResolvedValue(mock.record);
  for (const reader of [
    mock.post,
    mock.category,
    mock.portfolio,
    mock.showcase,
  ]) {
    reader
      .mockReset()
      .mockResolvedValue([{ lang: 'en', slug: 'synthetic-original' }]);
  }
  clearCanonicalConfigs();
  setCanonicalConfig({
    siteUrl: 'https://synthetic.example',
    defaultLocale: 'en',
    localePath: (path, locale) =>
      locale === 'en' ? path : `/${locale}${path}`,
  });
});

const cases = [
  { kind: 'page', prefix: '/', reader: mock.post },
  { kind: 'blog', prefix: '/blog/', reader: mock.post },
  { kind: 'category', prefix: '/category/', reader: mock.category },
  { kind: 'portfolio', prefix: '/portfolio/', reader: mock.portfolio },
  { kind: 'showcase', prefix: '/showcase/', reader: mock.showcase },
];

async function metadata(kind: string) {
  const renderer = getContentRenderer(kind);
  if (!renderer) throw new Error('Content renderer missing: ' + kind);
  return renderer.generateMetadata({
    slug: 'synthetic-localized',
    locale: 'de',
    baseUrl: 'https://synthetic.example',
  });
}

it('registers and reads every declared post-backed content type without another renderer branch', async () => {
  for (const type of CONTENT_TYPES) {
    if (type.postType === undefined) continue;
    await metadata(type.id);
    expect(mock.readPost).toHaveBeenLastCalledWith(
      'synthetic-localized',
      type.postType,
      'de'
    );
  }
});

it('uses the custom post type and prefix for metadata and translated sibling URLs', async () => {
  const value = await createPostContentRenderer(
    73,
    '/stories/'
  ).generateMetadata({
    slug: 'custom-story',
    locale: 'de',
    baseUrl: 'https://synthetic.example',
  });
  expect(mock.readPost).toHaveBeenCalledExactlyOnceWith(
    'custom-story',
    73,
    'de'
  );
  expect(value.alternates).toEqual({
    canonical: 'https://synthetic.example/de/stories/custom-story',
    languages: {
      de: 'https://synthetic.example/de/stories/custom-story',
      en: 'https://synthetic.example/stories/synthetic-original',
      'x-default': 'https://synthetic.example/stories/synthetic-original',
    },
  });
});

it('passes custom type and preview to the standard post renderer', async () => {
  const view = await createPostContentRenderer(73, '/stories/').render({
    slug: 'custom-story',
    locale: 'de',
    currentPage: 1,
    preview: 'synthetic-token',
  });
  if (
    !isValidElement<{ postType: number; slug: string; preview: string }>(view)
  )
    throw new Error('Post renderer returned no component');
  expect(view.props).toEqual({
    postType: 73,
    slug: 'custom-story',
    preview: 'synthetic-token',
  });
  expect(mock.readPost).toHaveBeenCalledExactlyOnceWith(
    'custom-story',
    73,
    'de',
    'synthetic-token'
  );
});

it('reports a missing record while the page can still look for a redirect', async () => {
  const missing = new Error('synthetic missing record');
  mock.readPost.mockRejectedValue(missing);
  await expect(
    createPostContentRenderer(73, '/stories/').render({
      slug: 'old-story',
      locale: 'de',
      currentPage: 1,
    })
  ).rejects.toBe(missing);
});

for (const item of cases) {
  it(
    'uses explicitly indexable siblings for ' + item.kind + ' SEO',
    async () => {
      const value = await metadata(item.kind);
      expect(item.reader).toHaveBeenCalledExactlyOnceWith(mock.record.id, {
        indexableOnly: true,
      });
      expect(value.title).toBe('Synthetic authored SEO');
      expect(value.alternates?.languages).toEqual({
        de: `https://synthetic.example/de${item.prefix}synthetic-localized`,
        en: `https://synthetic.example${item.prefix}synthetic-original`,
        'x-default': `https://synthetic.example${item.prefix}synthetic-original`,
      });
    }
  );
  it(
    'omits alternatives and sibling reads for a noindex ' + item.kind,
    async () => {
      mock.record.noindex = true;
      const value = await metadata(item.kind);
      expect(value.robots).toEqual({ index: false, follow: false });
      expect(value.alternates).toEqual({
        canonical: `https://synthetic.example/de${item.prefix}synthetic-localized`,
      });
      expect(item.reader).not.toHaveBeenCalled();
    }
  );
  it('preserves the existing fallback policy for ' + item.kind, async () => {
    mock.record.isFallback = true;
    const value = await metadata(item.kind);
    expect(value.robots).toEqual({ index: false, follow: true });
    expect(value.alternates).toEqual({
      canonical: `https://synthetic.example${item.prefix}synthetic-localized`,
    });
  });
}

it('reports public canonical profiles only on indexable non-fallback content', async () => {
  const url = 'https://synthetic.example/author/journal';
  mock.byline.mockResolvedValue([{ name: 'Journal', url, slug: 'journal' }]);
  const result = await metadata('blog');
  expect(result.authors).toEqual([{ name: 'Journal', url }]);
  expect(result.openGraph).toMatchObject({ authors: [url] });
  mock.record.isFallback = true;
  expect((await metadata('blog')).authors).toBeUndefined();
  mock.record.isFallback = false;
  mock.record.noindex = true;
  expect((await metadata('blog')).authors).toBeUndefined();
  expect(mock.byline).toHaveBeenCalledTimes(1);
});
