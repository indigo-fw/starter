import {
  createCmsSitemapFetchers,
  resolveCmsStaticPageLocales,
} from '../cms-sitemap';
import { beforeEach, expect, it, vi } from 'vitest';

import { ContentStatus, PostType } from '@/core/types/cms';
import { db } from '@/server/db';

const mock = vi.hoisted(() => ({ limit: vi.fn() }));
vi.mock('@/server/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: mock.limit,
          orderBy: () => ({ limit: mock.limit }),
        }),
      }),
    }),
  },
}));
beforeEach(() => {
  mock.limit.mockReset();
});

it('builds fetchers for every declared post type and respects explicit sitemap omission', () => {
  const fetchers = createCmsSitemapFetchers(db, [
    {
      id: 'page',
      postType: PostType.PAGE,
      urlPrefix: '/',
      sitemapSlug: 'pages',
    },
    {
      id: 'custom',
      postType: 73,
      urlPrefix: '/stories/',
      sitemapSlug: 'stories',
    },
    { id: 'omitted', postType: 74, urlPrefix: '/omitted/' },
    { id: 'unknown', urlPrefix: '/unknown/', sitemapSlug: 'unknown' },
  ]);
  expect(fetchers.map((fetcher) => fetcher.urlPrefix)).toEqual([
    '/',
    '/stories/',
  ]);
  expect(mock.limit).not.toHaveBeenCalled();
});
it('preserves a declared custom sitemap callback', async () => {
  const fetch = vi.fn(async () => [{ slug: 'custom', updatedAt: null }]);
  const [fetcher] = createCmsSitemapFetchers(db, [
    {
      id: 'custom',
      urlPrefix: '/custom/',
      sitemapSlug: 'custom',
      sitemapConfig: {
        priority: 0.8,
        changeFrequency: 'daily',
        fetchEntries: fetch,
      },
    },
  ]);
  expect(await fetcher?.fetch('de')).toEqual([
    { slug: 'custom', updatedAt: null },
  ]);
  expect(fetch).toHaveBeenCalledExactlyOnceWith('de');
});
it('uses only published indexable authored locales for coded routes with overrides', async () => {
  mock.limit.mockResolvedValue([
    { slug: '', lang: 'en', status: ContentStatus.PUBLISHED, noindex: false },
    { slug: '', lang: 'de', status: ContentStatus.PUBLISHED, noindex: true },
    { slug: '', lang: 'fr', status: ContentStatus.DRAFT, noindex: false },
  ]);
  const pages = await resolveCmsStaticPageLocales(
    db,
    [
      { path: '/', changeFrequency: 'daily', priority: 1 },
      { path: '/native-route', changeFrequency: 'weekly', priority: 0.5 },
    ],
    ['en', 'de', 'fr']
  );
  expect(pages[0]?.locales).toEqual(['en']);
  expect(pages[1]?.locales).toBeUndefined();
  expect(mock.limit).toHaveBeenCalledWith(6);
});
it('does not widen an explicit static locale restriction', async () => {
  mock.limit.mockResolvedValue([
    {
      slug: 'about',
      lang: 'en',
      status: ContentStatus.PUBLISHED,
      noindex: false,
    },
    {
      slug: 'about',
      lang: 'de',
      status: ContentStatus.PUBLISHED,
      noindex: false,
    },
  ]);
  expect(
    (
      await resolveCmsStaticPageLocales(
        db,
        [
          {
            path: '/about',
            changeFrequency: 'monthly',
            priority: 0.5,
            locales: ['de'],
          },
        ],
        ['en', 'de']
      )
    )[0]?.locales
  ).toEqual(['de']);
});
it('does not silently publish static variants when availability cannot be read', async () => {
  mock.limit.mockRejectedValue(new Error('Synthetic database failure'));
  await expect(
    resolveCmsStaticPageLocales(
      db,
      [{ path: '/', changeFrequency: 'daily', priority: 1 }],
      ['en']
    )
  ).rejects.toThrow('Synthetic database failure');
});
