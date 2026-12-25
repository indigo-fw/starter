import { getPageCmsLocales, publishedPageLocalesQuery } from '../page-locales';
import { drizzle } from 'drizzle-orm/postgres-js';
import { beforeEach, expect, it, vi } from 'vitest';

import { ContentStatus, PostType } from '@/core/types/cms';

const mock = vi.hoisted(() => ({ limit: vi.fn() }));
vi.mock('@/server/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ orderBy: () => ({ limit: mock.limit }) }),
      }),
    }),
  },
}));

beforeEach(() => {
  mock.limit.mockReset();
});

it('bounds the actual SQL to exact published, indexable, undeleted page overrides', () => {
  const query = publishedPageLocalesQuery(
    drizzle.mock(),
    'video-generator'
  ).toSQL();
  expect(query.sql).toContain('"cms_posts"."type" = $1');
  expect(query.sql).toContain('"cms_posts"."slug" = $2');
  expect(query.sql).toContain('"cms_posts"."status" = $3');
  expect(query.sql).toContain('"cms_posts"."published_at" <= $4');
  expect(query.sql).toContain('"cms_posts"."noindex" = $5');
  expect(query.sql).toContain('"cms_posts"."deleted_at" is null');
  expect(query.sql).toContain('order by "cms_posts"."lang" asc limit $6');
  expect(query.params).toEqual([
    PostType.PAGE,
    'video-generator',
    ContentStatus.PUBLISHED,
    expect.any(String),
    false,
    100,
  ]);
});

it('supports the empty homepage slug without replacing it with a CMS index path', () => {
  expect(publishedPageLocalesQuery(drizzle.mock(), '').toSQL().params[1]).toBe(
    ''
  );
});

it('returns only the read locales and deduplicates them without inventing a default', async () => {
  mock.limit.mockResolvedValue([
    { lang: 'de' },
    { lang: 'fr' },
    { lang: 'de' },
  ]);
  expect(await getPageCmsLocales('video-generator')).toEqual(['de', 'fr']);
  expect(mock.limit).toHaveBeenCalledWith(100);
});

it('returns no alternatives on read failure and permits a later read to recover', async () => {
  mock.limit.mockRejectedValueOnce(new Error('Synthetic read failure'));
  expect(await getPageCmsLocales('retry')).toEqual([]);
  mock.limit.mockResolvedValueOnce([{ lang: 'en' }, { lang: 'de' }]);
  expect(await getPageCmsLocales('retry')).toEqual(['en', 'de']);
});
