import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';

import { GET as blog } from '@/app/api/feed/blog/route';
import { GET as tag } from '@/app/api/feed/tag/[slug]/route';
import { GET as postDetail } from '@/app/api/v1/posts/[slug]/route';
import { GET as postList } from '@/app/api/v1/posts/route';
import { GET as discovery } from '@/app/llms.txt/route';
import {
  prepareTranslationCopy,
  updateContentStatus,
} from '@/core/crud/admin-crud';
import type { ScheduledPublishTarget } from '@/core/lib/content/scheduled-publish';
import {
  invalidateContentVarsCache,
  resolveContentVarsAsync,
} from '@/core/lib/content/vars';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import { withScopeAsync } from '@/core/lib/infra/scope';
import { setRegisteredSites } from '@/core/lib/site/registry';
import { ContentStatus, PostType } from '@/core/types/cms';
import type { DrizzleDB } from '@/server/db';
import * as schema from '@/server/db/schema';
import '@/server/jobs/content';

vi.mock('@/core/lib/infra/redis', () => ({ getRequestRedis: () => null }));
const targets = vi.hoisted(() => new Map<string, ScheduledPublishTarget>());
const state = vi.hoisted((): { db?: DrizzleDB } => ({}));
vi.mock('@/server/db', () => ({
  get db() {
    return state.db;
  },
}));
vi.mock('@/core/lib/content/scheduled-publish', () => ({
  registerScheduledPublishTarget: (target: ScheduledPublishTarget) =>
    targets.set(target.name, target),
  startContentPublishWorker: vi.fn(),
}));
vi.mock('@/generated/module-routers', () => ({ moduleRouters: {} }));

async function isolated(run: (db: DrizzleDB) => Promise<void>) {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('A local test database is required');
  const scope = 'publishing_' + crypto.randomUUID().replaceAll('-', '');
  const pg = createPostgresClient(url.href, {
    max: 3,
    connection: { search_path: scope },
    onnotice: () => {},
  });
  try {
    await pg.unsafe('CREATE SCHEMA ' + scope);
    try {
      for (const table of [
        'cms_posts',
        'cms_options',
        'cms_categories',
        'cms_terms',
        'cms_term_relationships',
      ]) {
        await pg.unsafe(
          'CREATE TABLE ' + table + ' (LIKE public.' + table + ' INCLUDING ALL)'
        );
      }
      state.db = drizzle(pg, { schema });
      await run(state.db);
    } finally {
      delete state.db;
      await pg.unsafe('DROP SCHEMA ' + scope + ' CASCADE');
    }
  } finally {
    await pg.end();
  }
}

it.each(['posts', 'categories'])(
  'only one worker can publish eligible %s after editor changes',
  async (name) => {
    await isolated(async (db) => {
      const target = targets.get(name);
      if (!target) throw Error('Publisher missing');
      const past = new Date(Date.now() - 60000);
      const future = new Date(Date.now() + 3600000);
      const rows = [
        'race',
        'rescheduled',
        'deleted',
        'draft',
        'future',
        'undated',
      ].map((slug) => ({
        slug,
        name: slug,
        title: slug,
        type: PostType.BLOG,
        lang: 'en',
        status: ContentStatus.SCHEDULED,
        publishedAt:
          slug === 'future' ? future : slug === 'undated' ? null : past,
      }));
      if (name === 'posts') await db.insert(schema.cmsPosts).values(rows);
      else await db.insert(schema.cmsCategories).values(rows);
      const pending = await target.findScheduled();
      expect(pending.map((item) => item.title).sort()).toEqual([
        'deleted',
        'draft',
        'race',
        'rescheduled',
      ]);
      const table = name === 'posts' ? 'cms_posts' : 'cms_categories';
      const title = name === 'posts' ? 'title' : 'name';
      await db.execute(
        'UPDATE ' +
          table +
          " SET published_at=NOW() + interval '1 day' WHERE slug='rescheduled'"
      );
      await db.execute(
        'UPDATE ' + table + " SET deleted_at=NOW() WHERE slug='deleted'"
      );
      await db.execute(
        'UPDATE ' +
          table +
          ' SET status=' +
          ContentStatus.DRAFT +
          " WHERE slug='draft'"
      );
      await db.execute(
        'UPDATE ' + table + ' SET ' + title + "='edited' WHERE slug='race'"
      );
      for (const item of pending) {
        if (item.title !== 'race') {
          expect(await target.publish(item.id)).toBe(false);
          continue;
        }
        const wins = await Promise.all([
          target.publish(item.id),
          target.publish(item.id),
        ]);
        expect(wins.filter(Boolean)).toEqual([
          { id: item.id, title: 'edited' },
        ]);
        expect(wins).toContain(false);
      }
      expect(await target.findScheduled()).toEqual([]);
    });
  }
);

it('scopes blog and tag feeds to the canonical site and suppresses future posts until due', async () => {
  setRegisteredSites([
    {
      id: 'alpha',
      name: 'Alpha',
      origins: ['https://alpha.example', 'https://alias.example'],
    },
    { id: 'beta', name: 'Beta', origins: ['https://beta.example'] },
  ]);
  try {
    await isolated(async (db) => {
      await db.insert(schema.cmsOptions).values([
        { key: 'site.name', value: 'Shared default' },
        { key: 'site.url', value: 'https://default.example' },
        { key: 'var.DETAIL', value: 'Original' },
      ]);
      for (const id of ['alpha', 'beta']) {
        expect(
          await withScopeAsync(id, () =>
            resolveContentVarsAsync('%SITE_NAME% %SITE_URL% %DETAIL%')
          )
        ).toBe(
          (id === 'alpha' ? 'Alpha' : 'Beta') +
            ' https://' +
            id +
            '.example Original'
        );
      }
      await db.execute(
        `UPDATE cms_options SET value='"Changed"'::jsonb WHERE key='var.DETAIL'`
      );
      invalidateContentVarsCache();
      for (const id of ['alpha', 'beta'])
        expect(
          await withScopeAsync(id, () => resolveContentVarsAsync('%DETAIL%'))
        ).toBe('Changed');
      const termId = crypto.randomUUID();
      await db.insert(schema.cmsTerms).values({
        id: termId,
        name: 'News',
        taxonomyId: 'tag',
        slug: 'news',
        lang: 'en',
      });
      const posts = ['legacy', 'due', 'future', 'deleted', 'draft'].map(
        (slug) => ({
          id: crypto.randomUUID(),
          slug,
          type: PostType.BLOG,
          lang: 'en',
          title: '%SITE_NAME% %SITE_URL% %DETAIL% ' + slug,
          status:
            slug === 'draft' ? ContentStatus.DRAFT : ContentStatus.PUBLISHED,
          deletedAt: slug === 'deleted' ? new Date() : null,
          publishedAt:
            slug === 'future'
              ? new Date(Date.now() + 3600000)
              : slug === 'due'
                ? new Date(0)
                : null,
        })
      );
      await db.insert(schema.cmsPosts).values(posts);
      await db
        .insert(schema.cmsTermRelationships)
        .values(
          posts.map(({ id }) => ({ objectId: id, taxonomyId: 'tag', termId }))
        );
      invalidateContentVarsCache();
      const feeds = (host: string) => {
        const request = (path: string) =>
          new NextRequest(
            'https://' + host + '/api/feed/' + path + '?lang=en',
            { headers: { host } }
          );
        return Promise.all([
          blog(request('blog')),
          tag(request('tag/news'), {
            params: Promise.resolve({ slug: 'news' }),
          }),
        ]);
      };
      const discover = (host: string) =>
        discovery(
          new Request('https://' + host + '/llms.txt', { headers: { host } })
        );
      expect((await discover('unknown.example')).status).toBe(421);
      const manifest = await (await discover('alias.example')).text();
      expect(manifest).toContain('# Alpha\n\n> Alpha\n');
      expect(manifest).not.toContain('Every API action');
      expect(await (await discover('beta.example')).text()).toContain(
        '# Beta\n\n> Beta\n'
      );
      expect(manifest).toContain('https://alpha.example/api/mcp');
      expect(manifest).not.toContain('alias.example');
      for (const res of await feeds('unknown.example'))
        expect(res.status).toBe(421);
      const [alpha, beta] = await Promise.all([
        feeds('alias.example'),
        feeds('beta.example'),
      ]);
      for (const [site, responses] of [
        ['alpha', alpha],
        ['beta', beta],
      ] as const) {
        for (const [index, res] of responses.entries()) {
          expect(res.status).toBe(200);
          const xml = await res.text();
          const name = site === 'alpha' ? 'Alpha' : 'Beta';
          expect(xml).toContain('| ' + name + '</title>');
          if (index === 0)
            expect(xml).toContain('Blog | ' + name + '</description>');
          expect(xml).toContain(
            name + ' https://' + site + '.example Changed legacy'
          );
          expect(xml).not.toContain('Shared default');
          expect(xml).toContain('https://' + site + '.example/blog/legacy');
          expect(xml).toContain('https://' + site + '.example/blog/due');
          expect(xml).not.toMatch(
            /blog\/(?:future|draft|deleted)|alias\.example/
          );
        }
      }
      await db.execute(
        "UPDATE cms_posts SET published_at=NOW() - interval '1 minute' WHERE slug='future'"
      );
      for (const res of await feeds('alias.example'))
        expect(await res.text()).toContain('https://alpha.example/blog/future');
    });
  } finally {
    invalidateContentVarsCache();
    setRegisteredSites(null);
  }
});

it('keeps keyed API data, errors and previews private while preserving preview authorization', async () => {
  setRegisteredSites([
    { id: 'alpha', name: 'Alpha', origins: ['https://alpha.example'] },
  ]);
  try {
    await isolated(async (db) => {
      const key = crypto.randomUUID();
      const previewToken = crypto.randomUUID();
      const fixture = {
        lang: 'en',
        type: PostType.BLOG,
        status: ContentStatus.PUBLISHED,
      };
      await db.insert(schema.cmsPosts).values([
        { ...fixture, slug: 'visible', title: 'Visible' },
        {
          ...fixture,
          slug: 'later',
          title: 'Later',
          previewToken,
          publishedAt: new Date(Date.now() + 3600000),
        },
      ]);
      const request = (path: string, apiKey?: string, host = 'alpha.example') =>
        new Request('https://' + host + '/api/v1/posts' + path, {
          headers: { host, ...(apiKey ? { 'x-api-key': apiKey } : {}) },
        });
      const detail = (token?: string) =>
        postDetail(
          request('/later' + (token ? '?preview=' + token : ''), key),
          { params: Promise.resolve({ slug: 'later' }) }
        );
      const check = (res: Response, status: number) => {
        expect(res.status).toBe(status);
        expect(res.headers.get('Cache-Control')).toBe('private, no-store');
        expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
      };
      expect((await postList(request('', key, 'unknown.example'))).status).toBe(
        421
      );
      check(await postList(request('')), 200);
      await db.insert(schema.cmsOptions).values({
        key: 'api.key',
        value: createHash('sha256').update(key).digest('hex'),
      });
      check(await postList(request('')), 401);
      check(await postList(request('', 'wrong')), 401);
      const list = await postList(request('?page=oops&pageSize=0', key));
      check(list, 200);
      expect(await list.json()).toMatchObject({
        data: [{ slug: 'visible' }],
        meta: { page: 1, pageSize: 1, total: 1 },
      });
      check(await detail(), 404);
      check(await detail('wrong'), 404);
      const preview = await detail(previewToken);
      check(preview, 200);
      expect(await preview.json()).toMatchObject({ data: { slug: 'later' } });
      await db.execute(
        "UPDATE cms_posts SET deleted_at=NOW() WHERE slug='later'"
      );
      check(await detail(previewToken), 404);
    });
  } finally {
    invalidateContentVarsCache();
    setRegisteredSites(null);
  }
});

it('writes publication and edit dates via the actual Drizzle property names', async () => {
  await isolated(async (db) => {
    const table = schema.cmsCategories;
    const id = crypto.randomUUID();
    await db.insert(table).values({
      id,
      slug: 'category',
      name: 'Example',
      title: 'Example',
      updatedAt: new Date(0),
    });
    const change = (status: number) =>
      updateContentStatus(
        db,
        table,
        table.id,
        table.status,
        table.publishedAt,
        table.updatedAt,
        id,
        status,
        'Category'
      );
    await change(ContentStatus.PUBLISHED);
    const [published] = await db
      .select()
      .from(table)
      .where(eq(table.id, id))
      .limit(1);
    expect(published?.publishedAt).toBeInstanceOf(Date);
    expect(published?.updatedAt.getTime()).toBeGreaterThan(0);
    await change(ContentStatus.DRAFT);
    await change(ContentStatus.PUBLISHED);
    const [again] = await db
      .select()
      .from(table)
      .where(eq(table.id, id))
      .limit(1);
    expect(again?.publishedAt).toEqual(published?.publishedAt);
    await db
      .update(table)
      .set({ deletedAt: new Date() })
      .where(eq(table.id, id));
    await expect(change(ContentStatus.DRAFT)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

it('links the first translation to the real source and rejects stale competing assignments', async () => {
  await isolated(async (db) => {
    const table = schema.cmsPosts;
    const id = crypto.randomUUID();
    await db.insert(table).values({
      id,
      slug: 'post',
      title: 'Post',
      type: PostType.PAGE,
      lang: 'en',
      status: ContentStatus.PUBLISHED,
    });
    const assign = () =>
      prepareTranslationCopy(db, table, table, id, 'post', null, 'de');
    const attempts = await Promise.allSettled([assign(), assign()]);
    const successes = attempts.filter(
      (attempt) => attempt.status === 'fulfilled'
    );
    expect(successes).toHaveLength(1);
    expect(
      attempts.find((attempt) => attempt.status === 'rejected')?.reason
    ).toMatchObject({ code: 'CONFLICT' });
    const [source] = await db
      .select()
      .from(table)
      .where(eq(table.id, id))
      .limit(1);
    expect(source?.translationGroup).toBeTruthy();
    expect(source?.translationGroup).toEqual(
      successes[0]?.value.translationGroup
    );
  });
});

it('prefers the requested language for unrelated posts sharing a slug', async () => {
  const { resolveCmsLink } = await import('@/core/lib/content/cms-link');
  await isolated(async (db) => {
    const slug = 'shared-' + crypto.randomUUID();
    await db.insert(schema.cmsPosts).values(
      ['en', 'de'].map((lang) => ({
        id: crypto.randomUUID(),
        title: lang + ' only',
        lang,
        slug,
        type: PostType.BLOG,
        status: ContentStatus.PUBLISHED,
        publishedAt: new Date(0),
      }))
    );
    const ref = { slug, type: 'blog' };
    expect(await resolveCmsLink({ ...ref, lang: 'de' }, 'en')).toMatchObject({
      locale: 'de',
      title: 'de only',
    });
    expect(await resolveCmsLink(ref, 'en')).toMatchObject({
      locale: 'en',
      title: 'en only',
    });
    expect(await resolveCmsLink({ ...ref, lang: 'en' }, 'de')).toMatchObject({
      locale: 'en',
      title: 'en only',
    });
  });
});
