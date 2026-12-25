import { generateSitemap } from '../seo/sitemap';
import type {
  SitemapConfig,
  SitemapFetcher,
  SitemapStaticPage,
} from '../seo/sitemap';
import { describe, expect, it } from 'vitest';

const BASE_CONFIG: SitemapConfig = {
  siteUrl: 'https://example.com',
  locales: ['en', 'de'],
  defaultLocale: 'en',
  isMultilingual: true,
  localePath: (path, locale) => (locale === 'en' ? path : `/${locale}${path}`),
};

const SINGLE_LOCALE_CONFIG: SitemapConfig = {
  ...BASE_CONFIG,
  locales: ['en'],
  isMultilingual: false,
};

describe('generateSitemap', () => {
  it('limits static pages and their alternatives to explicit available locales', async () => {
    const entries = await generateSitemap(
      { ...BASE_CONFIG, locales: ['en', 'de', 'fr'] },
      [
        {
          path: '/about',
          priority: 0.5,
          changeFrequency: 'monthly',
          locales: ['de', 'fr', 'xx'],
        },
      ],
      []
    );
    expect(entries.map((entry) => entry.url)).toEqual([
      'https://example.com/de/about',
      'https://example.com/fr/about',
    ]);
    expect(entries[0]?.alternates?.languages).toEqual({
      de: 'https://example.com/de/about',
      fr: 'https://example.com/fr/about',
    });
  });
  it('does not list explicitly unavailable static pages', async () => {
    expect(
      await generateSitemap(
        BASE_CONFIG,
        [
          {
            path: '/hidden',
            priority: 0.5,
            changeFrequency: 'monthly',
            locales: [],
          },
        ],
        []
      )
    ).toEqual([]);
  });
  it('uses actual grouped translated slugs without inventing other locales', async () => {
    const fetcher: SitemapFetcher = {
      urlPrefix: '/blog/',
      priority: 0.5,
      changeFrequency: 'weekly',
      fetch: async (locale) =>
        locale === 'en'
          ? [{ slug: 'hello', translationGroup: 'a' }]
          : locale === 'de'
            ? [{ slug: 'hallo', translationGroup: 'a' }]
            : [],
    };
    const entries = await generateSitemap(
      { ...BASE_CONFIG, locales: ['en', 'de', 'fr'] },
      [],
      [fetcher]
    );
    expect(entries).toHaveLength(2);
    for (const entry of entries)
      expect(entry.alternates?.languages).toEqual({
        en: 'https://example.com/blog/hello',
        de: 'https://example.com/de/blog/hallo',
        'x-default': 'https://example.com/blog/hello',
      });
  });
  it('does not infer translations from unrelated entries or matching ungrouped slugs', async () => {
    const entries = await generateSitemap(
      BASE_CONFIG,
      [],
      [
        {
          urlPrefix: '/tag/',
          priority: 0.5,
          changeFrequency: 'monthly',
          fetch: async () => [{ slug: 'shared' }],
        },
      ]
    );
    expect(entries).toHaveLength(2);
    expect(entries.every((entry) => entry.alternates === undefined)).toBe(true);
  });
  it('supports explicit locale-independent entities but only in locales actually returned', async () => {
    const entries = await generateSitemap(
      { ...BASE_CONFIG, locales: ['en', 'de', 'fr'] },
      [],
      [
        {
          urlPrefix: '/store/',
          priority: 0.5,
          changeFrequency: 'monthly',
          translationMode: 'same-slug',
          fetch: async (locale) =>
            locale === 'en' ? [] : [{ slug: 'product' }],
        },
      ]
    );
    expect(entries).toHaveLength(2);
    expect(entries[0]?.alternates?.languages).toEqual({
      de: 'https://example.com/de/store/product',
      fr: 'https://example.com/fr/store/product',
    });
  });
  it('omits ambiguous translation groups instead of choosing one URL per locale', async () => {
    const entries = await generateSitemap(
      BASE_CONFIG,
      [],
      [
        {
          urlPrefix: '/blog/',
          priority: 0.5,
          changeFrequency: 'monthly',
          fetch: async (locale) =>
            locale === 'en'
              ? [
                  { slug: 'one', translationGroup: 'a' },
                  { slug: 'two', translationGroup: 'a' },
                ]
              : [{ slug: 'eins', translationGroup: 'a' }],
        },
      ]
    );
    expect(entries).toHaveLength(3);
    expect(entries.every((entry) => entry.alternates === undefined)).toBe(true);
  });
  it('generates entries for static pages per locale', async () => {
    const pages: SitemapStaticPage[] = [
      {
        path: '/',
        changeFrequency: 'daily',
        priority: 0.9,
        defaultLocalePriority: 1,
      },
    ];

    const entries = await generateSitemap(BASE_CONFIG, pages, []);

    expect(entries).toHaveLength(2); // en + de
    expect(entries[0].url).toBe('https://example.com/');
    expect(entries[0].priority).toBe(1); // defaultLocalePriority
    expect(entries[1].url).toBe('https://example.com/de/');
    expect(entries[1].priority).toBe(0.9);
  });

  it('includes hreflang alternates when multilingual', async () => {
    const pages: SitemapStaticPage[] = [
      { path: '/about', changeFrequency: 'monthly', priority: 0.5 },
    ];

    const entries = await generateSitemap(BASE_CONFIG, pages, []);

    expect(entries[0].alternates?.languages).toEqual({
      en: 'https://example.com/about',
      de: 'https://example.com/de/about',
      'x-default': 'https://example.com/about',
    });
  });

  it('omits alternates for single-locale sites', async () => {
    const pages: SitemapStaticPage[] = [
      { path: '/', changeFrequency: 'daily', priority: 1 },
    ];

    const entries = await generateSitemap(SINGLE_LOCALE_CONFIG, pages, []);

    expect(entries).toHaveLength(1);
    expect(entries[0].alternates).toBeUndefined();
  });

  it('generates entries from content fetchers', async () => {
    const fetchers: SitemapFetcher[] = [
      {
        urlPrefix: '/blog/',
        priority: 0.6,
        changeFrequency: 'weekly',
        fetch: async () => [
          { slug: 'hello-world', updatedAt: new Date('2025-01-01') },
          { slug: 'second-post', updatedAt: null },
        ],
      },
    ];

    const entries = await generateSitemap(SINGLE_LOCALE_CONFIG, [], fetchers);

    expect(entries).toHaveLength(2);
    expect(entries[0].url).toBe('https://example.com/blog/hello-world');
    expect(entries[0].lastModified).toEqual(new Date('2025-01-01'));
    expect(entries[1].url).toBe('https://example.com/blog/second-post');
    expect(entries[1].lastModified).toBeUndefined();
  });

  it('handles root urlPrefix correctly', async () => {
    const fetchers: SitemapFetcher[] = [
      {
        urlPrefix: '/',
        priority: 0.7,
        changeFrequency: 'weekly',
        fetch: async () => [{ slug: 'about' }],
      },
    ];

    const entries = await generateSitemap(SINGLE_LOCALE_CONFIG, [], fetchers);

    expect(entries[0].url).toBe('https://example.com/about');
  });

  it('combines static pages and fetcher results', async () => {
    const pages: SitemapStaticPage[] = [
      { path: '/', changeFrequency: 'daily', priority: 1 },
    ];
    const fetchers: SitemapFetcher[] = [
      {
        urlPrefix: '/blog/',
        priority: 0.6,
        changeFrequency: 'weekly',
        fetch: async () => [{ slug: 'post-1' }],
      },
    ];

    const entries = await generateSitemap(
      SINGLE_LOCALE_CONFIG,
      pages,
      fetchers
    );

    expect(entries).toHaveLength(2);
    expect(entries[0].url).toContain('/');
    expect(entries[1].url).toContain('/blog/post-1');
  });

  it('fetches per locale for multilingual sites', async () => {
    const fetchCalls: string[] = [];
    const fetchers: SitemapFetcher[] = [
      {
        urlPrefix: '/blog/',
        priority: 0.6,
        changeFrequency: 'weekly',
        fetch: async (locale) => {
          fetchCalls.push(locale);
          return [{ slug: `post-${locale}` }];
        },
      },
    ];

    const entries = await generateSitemap(BASE_CONFIG, [], fetchers);

    expect(fetchCalls).toEqual(['en', 'de']);
    expect(entries).toHaveLength(2);
    expect(entries[0].url).toBe('https://example.com/blog/post-en');
    expect(entries[1].url).toBe('https://example.com/de/blog/post-de');
  });

  it('does not stamp static pages with "now" as lastModified', async () => {
    const pages: SitemapStaticPage[] = [
      { path: '/', changeFrequency: 'daily', priority: 1 },
      {
        path: '/about',
        changeFrequency: 'monthly',
        priority: 0.5,
        lastModified: new Date('2025-06-01'),
      },
    ];

    const entries = await generateSitemap(SINGLE_LOCALE_CONFIG, pages, []);

    expect(entries[0].lastModified).toBeUndefined();
    expect(entries[1].lastModified).toEqual(new Date('2025-06-01'));
  });

  it('omits an invalid updatedAt instead of serializing Invalid Date', async () => {
    const fetchers: SitemapFetcher[] = [
      {
        urlPrefix: '/blog/',
        priority: 0.6,
        changeFrequency: 'weekly',
        fetch: async () => [
          { slug: 'broken', updatedAt: new Date('not-a-date') },
        ],
      },
    ];

    const entries = await generateSitemap(SINGLE_LOCALE_CONFIG, [], fetchers);

    expect(entries[0].lastModified).toBeUndefined();
  });

  it('lists each URL once', async () => {
    const pages: SitemapStaticPage[] = [
      { path: '/', changeFrequency: 'daily', priority: 1 },
    ];
    const fetchers: SitemapFetcher[] = [
      {
        urlPrefix: '/',
        priority: 0.7,
        changeFrequency: 'weekly',
        // Same slug reported for both locales by a locale-agnostic fetcher
        fetch: async () => [{ slug: 'shared' }],
      },
    ];
    // localePath that drops the locale prefix entirely
    const config: SitemapConfig = {
      ...BASE_CONFIG,
      localePath: (path) => path,
    };

    const entries = await generateSitemap(config, pages, fetchers);

    expect(entries.map((e) => e.url)).toEqual([
      'https://example.com/',
      'https://example.com/shared',
    ]);
  });

  it('returns empty array when no pages or fetchers', async () => {
    const entries = await generateSitemap(SINGLE_LOCALE_CONFIG, [], []);
    expect(entries).toEqual([]);
  });
});
