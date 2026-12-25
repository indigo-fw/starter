import {
  getCmsOverride,
  getPageCmsOverride,
  initCmsOverrideSync,
  invalidateCmsOverrideCache,
} from '../cms-override';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setRegisteredSites } from '@/core/lib/site/registry';
import { currentSite } from '@/core/lib/site/registry';
import { db } from '@/server/db';

const readHost = vi.hoisted(() => vi.fn());
vi.mock('next/headers', () => ({ headers: readHost }));

const presentation = vi.hoisted(() => ({
  name: 'Example',
  failAssets: false,
  locales: [] as string[],
  calls: [] as string[],
}));
vi.mock('@/core/lib/content/vars', () => ({
  resolveRecordVarsAsync: async (
    record: Record<string, unknown>,
    locale: string
  ) =>
    Object.fromEntries(
      Object.entries(record).map(([k, v]) => [
        k,
        typeof v === 'string'
          ? v
              .replaceAll(
                '%SITE_NAME%',
                currentSite()?.name ?? presentation.name
              )
              .replaceAll('%CURRENT_DATE%', locale)
          : v,
      ])
    ),
}));
vi.mock('@/core/lib/content/asset-link', () => ({
  resolveRecordAssetUris: async <T extends Record<string, unknown>>(
    record: T
  ) => {
    presentation.calls.push('assets');
    if (presentation.failAssets) throw new Error('asset service unavailable');
    return Object.fromEntries(
      Object.entries(record).map(([key, value]) => [
        key,
        typeof value === 'string'
          ? value.replaceAll('cms://asset/hero.webp', '/storage/hero.webp')
          : value,
      ])
    );
  },
}));
vi.mock('@/core/lib/content/cms-link', () => ({
  resolveRecordCmsLinks: async <T extends Record<string, unknown>>(
    record: T,
    locale: string
  ) => {
    presentation.calls.push('links');
    presentation.locales.push(locale);
    return Object.fromEntries(
      Object.entries(record).map(([key, value]) => [
        key,
        typeof value === 'string'
          ? value.replaceAll('cms://guide', `/${locale}/guide`)
          : value,
      ])
    );
  },
}));

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const { limit, publisher, subscriber, redis } = vi.hoisted(() => {
  const limit = vi.fn();
  const publisher = { publish: vi.fn().mockResolvedValue(1) };
  const handlers: Array<(channel: string) => void> = [];
  const subscriber = {
    subscribe: vi.fn().mockResolvedValue(undefined),
    on: vi.fn((_event: string, handler: (channel: string) => void) => {
      if (_event === 'message') handlers.push(handler);
    }),
    /** Simulate a message arriving from another instance */
    emit: (channel: string) => handlers.forEach((h) => h(channel)),
  };
  const redis = { enabled: true };
  return { limit, publisher, subscriber, redis };
});

vi.mock('@/server/db', () => {
  const where = vi.fn().mockReturnValue({ limit });
  const from = vi.fn().mockReturnValue({ where });
  const select = vi.fn().mockReturnValue({ from });
  return { db: { select } };
});

vi.mock('@/server/db/schema/cms', () => ({
  cmsPosts: {
    title: 'title',
    seoTitle: 'seo_title',
    metaDescription: 'meta_description',
    noindex: 'noindex',
    jsonLd: 'json_ld',
    content: 'content',
  },
}));

vi.mock('@/core/crud/page-seo', () => ({
  pageOverrideCandidate: vi.fn(() => 'WHERE'),
}));

vi.mock('@/core/lib/i18n/locale-server', () => ({
  getLocale: vi.fn().mockResolvedValue('en'),
}));

vi.mock('@/core/lib/infra/redis', () => ({
  getPublisher: () => (redis.enabled ? publisher : null),
  getSubscriber: () => (redis.enabled ? subscriber : null),
}));

const ROW = {
  seoTitle: 'Blog',
  metaDescription: 'All posts',
  noindex: false,
  jsonLd: null,
  content: '<p>Hi</p>',
};

const HOUR = 60 * 60 * 1000;

beforeEach(async () => {
  await initCmsOverrideSync();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-13T10:00:00Z'));
  limit.mockReset();
  presentation.name = 'Example';
  presentation.failAssets = false;
  presentation.locales = [];
  presentation.calls = [];
  publisher.publish.mockClear();
  // Start every test from an empty cache — the module keeps it across tests
  invalidateCmsOverrideCache();
});

describe('coded-page presentation', () => {
  it('retains the authored h1 and resolves its variables without treating it as SEO', async () => {
    limit.mockResolvedValue([{ ...ROW, title: 'Meet %SITE_NAME%' }]);
    expect(await getPageCmsOverride('heading')).toEqual({
      title: 'Meet Example',
      seo: {
        seoTitle: 'Blog',
        metaDescription: 'All posts',
        noindex: false,
        jsonLd: null,
      },
      content: '<p>Hi</p>',
    });
    expect((await getCmsOverride(db, 'heading', 'en'))?.title).toBe(
      'Meet %SITE_NAME%'
    );
    expect(limit).toHaveBeenCalledTimes(1);
  });
  it('resolves SEO variables, static assets and CMS links while retaining authored cached values', async () => {
    const authored = {
      ...ROW,
      seoTitle: 'Explore %SITE_NAME%',
      metaDescription: '%CURRENT_DATE%',
      content: '{{image src="cms://asset/hero.webp"}} [Guide](cms://guide)',
      jsonLd: '{"name":"%SITE_NAME%"}',
    };
    limit.mockResolvedValue([authored]);
    expect(await getPageCmsOverride('presentation')).toEqual({
      seo: {
        seoTitle: 'Explore Example',
        metaDescription: 'en',
        noindex: false,
        jsonLd: '{"name":"Example"}',
      },
      content: '{{image src="/storage/hero.webp"}} [Guide](/en/guide)',
    });
    expect(presentation.calls).toEqual(['assets', 'links']);
    expect(presentation.locales).toEqual(['en']);
    expect((await getCmsOverride(db, 'presentation', 'en'))?.seo.seoTitle).toBe(
      'Explore %SITE_NAME%'
    );
    expect(authored.content).toContain('cms://asset/');
    expect(limit).toHaveBeenCalledTimes(1);
  });

  it('reflects new variable values without another CMS query', async () => {
    limit.mockResolvedValue([{ ...ROW, seoTitle: '%SITE_NAME%' }]);
    expect((await getPageCmsOverride('name'))?.seo.seoTitle).toBe('Example');
    presentation.name = 'Changed';
    expect((await getPageCmsOverride('name'))?.seo.seoTitle).toBe('Changed');
    expect(limit).toHaveBeenCalledTimes(1);
  });

  it('recovers from presentation failures without poisoning the authored cache', async () => {
    limit.mockResolvedValue([{ ...ROW, content: 'cms://asset/hero.webp' }]);
    presentation.failAssets = true;
    expect(await getPageCmsOverride('retry')).toBeNull();
    presentation.failAssets = false;
    expect((await getPageCmsOverride('retry'))?.content).toBe(
      '/storage/hero.webp'
    );
    expect(limit).toHaveBeenCalledTimes(1);
  });
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('getCmsOverride cache', () => {
  it('does not repopulate an invalidated cache from an earlier read', async () => {
    limit
      .mockImplementationOnce(async () => {
        invalidateCmsOverrideCache();
        return [ROW];
      })
      .mockResolvedValue([]);
    expect(await getCmsOverride(db, 'withdrawn', 'en')).toBeNull();
    expect(await getCmsOverride(db, 'withdrawn', 'en')).toBeNull();
    expect(limit).toHaveBeenCalledTimes(2);
  });

  it('hides future overrides without caching a miss past the release time', async () => {
    const publishedAt = new Date(Date.now() + 1000);
    limit.mockResolvedValue([{ ...ROW, publishedAt }]);
    expect(await getCmsOverride(db, 'future', 'en')).toBeNull();
    vi.setSystemTime(publishedAt);
    const visible = await getCmsOverride(db, 'future', 'en');
    expect(visible?.seo.seoTitle).toBe('Blog');
    expect(visible?.seo).not.toHaveProperty('publishedAt');
    expect(limit).toHaveBeenCalledTimes(2);
  });

  it('queries once, then serves the override from memory', async () => {
    limit.mockResolvedValue([ROW]);

    const first = await getCmsOverride(db, 'blog', 'en');
    const second = await getCmsOverride(db, 'blog', 'en');

    expect(first).toEqual({
      seo: {
        seoTitle: 'Blog',
        metaDescription: 'All posts',
        noindex: false,
        jsonLd: null,
      },
      content: '<p>Hi</p>',
    });
    expect(second).toBe(first);
    expect(limit).toHaveBeenCalledTimes(1);
  });

  it('caches "no override" so the common case costs zero DB calls', async () => {
    limit.mockResolvedValue([]);

    expect(await getCmsOverride(db, 'pricing', 'en')).toBeNull();
    expect(await getCmsOverride(db, 'pricing', 'en')).toBeNull();
    expect(await getPageCmsOverride('pricing')).toBeNull();

    expect(limit).toHaveBeenCalledTimes(1);
  });

  it('keys by slug and lang', async () => {
    limit.mockResolvedValue([]);

    await getCmsOverride(db, 'blog', 'en');
    await getCmsOverride(db, 'blog', 'de');
    await getCmsOverride(db, 'store', 'en');

    expect(limit).toHaveBeenCalledTimes(3);
  });

  it('expires a hit after 1 h but keeps a miss for 24 h', async () => {
    limit.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([]);
    await getCmsOverride(db, 'blog', 'en'); // hit
    await getCmsOverride(db, 'pricing', 'en'); // miss
    expect(limit).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(HOUR + 1);
    limit.mockResolvedValue([ROW]);
    await getCmsOverride(db, 'blog', 'en');
    await getCmsOverride(db, 'pricing', 'en');
    expect(limit).toHaveBeenCalledTimes(3); // only the hit was refetched

    vi.advanceTimersByTime(23 * HOUR);
    await getCmsOverride(db, 'pricing', 'en');
    expect(limit).toHaveBeenCalledTimes(4);
  });

  it('does not cache a failed lookup', async () => {
    limit.mockRejectedValueOnce(new Error('db down')).mockResolvedValue([ROW]);

    expect(await getPageCmsOverride('blog')).toBeNull();
    expect(await getPageCmsOverride('blog')).not.toBeNull();
    expect(limit).toHaveBeenCalledTimes(2);
  });
});

describe('invalidation', () => {
  it('clears the local cache and broadcasts to other instances', async () => {
    limit.mockResolvedValue([]);
    await getCmsOverride(db, 'blog', 'en');

    invalidateCmsOverrideCache();
    // The publish rides on the memoized init promise
    await initCmsOverrideSync();
    await Promise.resolve();

    expect(publisher.publish).toHaveBeenCalledWith(
      'cms-override:invalidate',
      '1'
    );

    await getCmsOverride(db, 'blog', 'en');
    expect(limit).toHaveBeenCalledTimes(2);
  });

  it('drops the cache when another instance broadcasts', async () => {
    limit.mockResolvedValue([]);
    await getCmsOverride(db, 'blog', 'en');
    await initCmsOverrideSync();
    expect(subscriber.subscribe).toHaveBeenCalledWith(
      'cms-override:invalidate'
    );

    subscriber.emit('some-other-channel');
    await getCmsOverride(db, 'blog', 'en');
    expect(limit).toHaveBeenCalledTimes(1);

    subscriber.emit('cms-override:invalidate');
    await getCmsOverride(db, 'blog', 'en');
    expect(limit).toHaveBeenCalledTimes(2);
  });
});

it('resolves a standalone CMS slot inside its request site and rejects unrelated domains', async () => {
  limit.mockResolvedValue([{ ...ROW, content: 'Welcome to %SITE_NAME%' }]);
  setRegisteredSites([
    { id: 'first', name: 'First', origins: ['https://first.test'] },
    { id: 'second', name: 'Second', origins: ['https://second.test'] },
  ]);
  try {
    for (const host of ['first.test', 'second.test', 'unknown.test'])
      readHost.mockResolvedValueOnce(new Headers({ host }));
    const render = () => getPageCmsOverride('welcome');
    const [one, two] = await Promise.all([render(), render()]);
    expect(one?.content).toBe('Welcome to First');
    expect(two?.content).toBe('Welcome to Second');
    await expect(render()).rejects.toThrow();
  } finally {
    setRegisteredSites(null);
    readHost.mockReset();
  }
});
