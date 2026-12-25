import { readPublishedAuthors } from '../lib/post-authors';
import { authorsRouter } from '../routers/authors';
import { cmsAuthorRelationships, cmsAuthors } from '../schema/authors';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { Role } from '@/core/policy';
import { ContentStatus, PostType } from '@/core/types/cms';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import {
  cmsContentRevisions,
  cmsPosts,
  cmsSlugRedirects,
} from '@/server/db/schema/cms';
import { cmsPostsRouter } from '@/server/routers/cms/posts';
import type { Context } from '@/server/trpc';

vi.hoisted(() => {
  vi.stubEnv(
    'BETTER_AUTH_SECRET',
    'synthetic-cms-editor-secret-for-fixture-only'
  );
  vi.stubEnv('BETTER_AUTH_URL', 'http://127.0.0.1:15429');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://127.0.0.1:15429');
});

vi.mock('@/core/lib/infra/audit', () => ({ logAudit: vi.fn() }));
vi.mock('@/core/lib/webhooks/webhooks', () => ({ dispatchWebhook: vi.fn() }));
vi.mock('@/core/lib/content/cms-link', () => ({
  broadcastCmsLinkInvalidation: vi.fn(),
}));

const actor = crypto.randomUUID();
const first = crypto.randomUUID();
const second = crypto.randomUUID();
const missing = crypto.randomUUID();
const prefix = 'synthetic-editorial-' + actor;
let owned = false;

function context(role: (typeof Role)[keyof typeof Role] = Role.EDITOR) {
  const now = new Date();
  const ctx: Context = {
    headers: new Headers(),
    activeOrganizationId: null,
    db,
    session: {
      user: {
        id: actor,
        name: 'Synthetic CMS editor',
        email: actor + '@example.test',
        emailVerified: true,
        role,
        banned: false,
        lang: null,
        createdAt: now.toISOString(),
        updatedAt: now,
      },
      session: {
        id: actor,
        userId: actor,
        activeOrganizationId: null,
        token: 'synthetic-session',
        expiresAt: new Date(now.getTime() + 60_000),
        createdAt: now,
        updatedAt: now,
      },
    },
  };
  return ctx;
}
function caller(role: (typeof Role)[keyof typeof Role] = Role.EDITOR) {
  return cmsPostsRouter.createCaller(context(role));
}

const postInput = (suffix: string) => ({
  type: PostType.BLOG,
  title: 'Synthetic editorial article',
  slug: prefix + '-' + suffix,
  lang: 'en',
});

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.port !== '51886' ||
    !/^\/indigo_test_media_[a-f0-9]{32}$/.test(url.pathname)
  )
    throw new Error('Exclusive owned synthetic CMS database required');
  owned = true;
  await db.insert(user).values({
    id: actor,
    name: 'Synthetic CMS editor',
    email: actor + '@example.test',
    role: Role.EDITOR,
    emailVerified: true,
  });
  await db.insert(cmsAuthors).values([
    { id: first, name: 'First synthetic author', slug: prefix + '-first' },
    { id: second, name: 'Second synthetic author', slug: prefix + '-second' },
  ]);
});

afterAll(async () => {
  if (!owned) return;
  await db.delete(cmsAuthors).where(inArray(cmsAuthors.id, [first, second]));
  await db.delete(cmsPosts).where(eq(cmsPosts.authorId, actor));
  await db.delete(user).where(eq(user.id, actor));
});

it('creates, replaces, preserves and clears ordered editorial authors through the CMS', async () => {
  const cms = caller();
  const post = await cms.create({
    ...postInput('order'),
    authorIds: [second, first],
  });
  expect((await cms.get({ id: post.id })).editorialAuthors).toEqual([
    { id: second, name: 'Second synthetic author' },
    { id: first, name: 'First synthetic author' },
  ]);
  await cms.update({ id: post.id, title: 'Changed title' });
  expect(
    (await cms.get({ id: post.id })).editorialAuthors?.map(({ id }) => id)
  ).toEqual([second, first]);
  await cms.update({ id: post.id, authorIds: [first, second] });
  expect(
    (await cms.get({ id: post.id })).editorialAuthors?.map(({ id }) => id)
  ).toEqual([first, second]);
  await cms.update({ id: post.id, authorIds: [] });
  expect((await cms.get({ id: post.id })).editorialAuthors).toEqual([]);
});

it('rolls back the post, slug redirect and author assignments when a selection is invalid', async () => {
  const cms = caller();
  const invalid = postInput('failed-create');
  await expect(
    cms.create({ ...invalid, authorIds: [missing] })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(
    await db
      .select({ id: cmsPosts.id })
      .from(cmsPosts)
      .where(eq(cmsPosts.slug, invalid.slug))
      .limit(1)
  ).toEqual([]);
  const post = await cms.create({
    ...postInput('rollback'),
    authorIds: [first],
  });
  await expect(
    cms.update({
      id: post.id,
      slug: prefix + '-renamed',
      title: 'Should roll back',
      authorIds: [second, missing],
    })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(await cms.get({ id: post.id })).toMatchObject({
    slug: post.slug,
    title: post.title,
    editorialAuthors: [{ id: first, name: 'First synthetic author' }],
  });
  expect(
    await db
      .select({ id: cmsSlugRedirects.id })
      .from(cmsSlugRedirects)
      .where(eq(cmsSlugRedirects.contentId, post.id))
      .limit(1)
  ).toEqual([]);
  expect(
    await db
      .select({ id: cmsContentRevisions.id })
      .from(cmsContentRevisions)
      .where(eq(cmsContentRevisions.contentId, post.id))
      .limit(1)
  ).toEqual([]);
});

it('refuses author writes on an unsupported post type and for a non-editor', async () => {
  await expect(
    caller().create({
      ...postInput('page'),
      type: PostType.PAGE,
      authorIds: [first],
    })
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await expect(
    caller(Role.USER).create({
      ...postInput('user'),
      authorIds: [first],
    })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  const orphaned = await db
    .select({ id: cmsAuthorRelationships.objectId })
    .from(cmsAuthorRelationships)
    .where(eq(cmsAuthorRelationships.authorId, missing))
    .limit(1);
  expect(orphaned).toEqual([]);
});

it('rolls back an author edit when another field in the same save fails', async () => {
  const cms = caller();
  const post = await cms.create({
    ...postInput('taxonomy-rollback'),
    authorIds: [first],
  });
  await expect(
    cms.update({
      id: post.id,
      title: 'Should roll back with its authors',
      authorIds: [second],
      categoryIds: [missing, missing],
    })
  ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  expect(await cms.get({ id: post.id })).toMatchObject({
    title: post.title,
    categoryIds: [],
    editorialAuthors: [{ id: first, name: 'First synthetic author' }],
  });
});

it('omits private and non-public assignments from the public API', async () => {
  const post = await caller().create({
    ...postInput('public'),
    status: ContentStatus.DRAFT,
    authorIds: [second, first],
  });
  const api = authorsRouter.createCaller(context(Role.USER));
  const read = () =>
    api.getForObject({ objectId: post.id, contentType: 'blog' });
  expect(await read()).toEqual([]);
  await db
    .update(cmsPosts)
    .set({ status: ContentStatus.PUBLISHED, publishedAt: null })
    .where(eq(cmsPosts.id, post.id));
  expect((await read()).map((p) => p.id)).toEqual([second, first]);
  expect(await readPublishedAuthors(db, post.id, 'page')).toEqual([]);
  await db
    .update(cmsPosts)
    .set({ publishedAt: new Date(Date.now() + 3600000) })
    .where(eq(cmsPosts.id, post.id));
  expect(await read()).toEqual([]);
  await db
    .update(cmsPosts)
    .set({ publishedAt: null, deletedAt: new Date() })
    .where(eq(cmsPosts.id, post.id));
  expect(await read()).toEqual([]);
});
