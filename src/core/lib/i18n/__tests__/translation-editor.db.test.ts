// @vitest-environment node
import {
  changeTranslation,
  listTranslations,
  translationChange,
} from '../translation-editor';
import {
  forgetTranslationOverrides,
  translationOption,
  withTranslationOverrides,
} from '../translation-overrides';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { createPostgresClient } from '@/core/lib/infra/postgres';
import type { DrizzleDB } from '@/server/db';
import * as schema from '@/server/db/schema';

const runtime = vi.hoisted(() => ({ db: undefined as DrizzleDB | undefined }));
vi.mock('@/server/db', () => ({
  get db() {
    if (!runtime.db) throw Error('Use isolated DB');
    return runtime.db;
  },
}));
vi.mock('../../../../../locales/build/de.json', () => ({
  default: {
    General: {
      'Hello {name}@@@': 'Hallo {name}.',
      'Read <b>more</b>': 'Mehr <b>lesen</b>',
      Save: 'Speichern',
    },
  },
}));

let db: DrizzleDB;
let client: ReturnType<typeof createPostgresClient>;
let actorId = '';
const locale = 'de' as const;
const option = translationOption(locale);
const all = { locale, search: '', changed: false, page: 1 };
const hello = {
  locale,
  namespace: 'General',
  key: 'Hello {name}@@@',
  expected: 'Hallo {name}.',
  text: 'Servus {name}.',
};
const built = { General: { [hello.key]: hello.expected, Save: 'Speichern' } };

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Disposable test DB required');
  client = createPostgresClient(url.href, { max: 4, onnotice: () => {} });
  db = drizzle(client, { schema });
  runtime.db = db;
  actorId = crypto.randomUUID();
  await db.insert(schema.user).values({
    id: actorId,
    email: `${actorId}@example.test`,
    name: 'Synthetic',
  });
});
beforeEach(async () => {
  await db.delete(schema.cmsOptions).where(eq(schema.cmsOptions.key, option));
  forgetTranslationOverrides(locale);
});
afterAll(() => client.end());

it('shows a correction to visitors, keeps its history and brings the original back', async () => {
  expect(await withTranslationOverrides(locale, built)).toBe(built);
  await changeTranslation(db, actorId, hello);
  const merged = await withTranslationOverrides(locale, built);
  expect(merged.General).toEqual({
    [hello.key]: hello.text,
    Save: 'Speichern',
  });
  // One catalogue stays in memory, whatever the number of requests.
  expect(await withTranslationOverrides(locale, built)).toBe(merged);
  expect(await listTranslations({ ...all, changed: true })).toMatchObject({
    total: 1,
    changes: 1,
    items: [{ english: 'Hello {name}.', built: hello.expected, changed: true }],
  });
  const [entry] = await db
    .select()
    .from(schema.cmsAuditLog)
    .where(eq(schema.cmsAuditLog.userId, actorId))
    .limit(1);
  expect(entry).toMatchObject({
    action: 'translation.change',
    entityId: locale,
    metadata: { before: hello.expected, after: hello.text },
  });
  await changeTranslation(db, actorId, {
    ...hello,
    expected: hello.text,
    text: null,
  });
  expect((await listTranslations({ ...all, changed: true })).total).toBe(0);
});

it('refuses an unknown text and one that loses a name or a tag', async () => {
  for (const change of [
    { ...hello, key: 'Unknown' },
    { ...hello, namespace: 'Unknown' },
  ])
    await expect(changeTranslation(db, actorId, change)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  for (const change of [
    { ...hello, text: 'Servus' },
    { ...hello, text: 'Servus {name} {other}' },
    {
      ...hello,
      key: 'Read <b>more</b>',
      expected: 'Mehr <b>lesen</b>',
      text: 'Mehr <script>lesen</script>',
    },
  ])
    await expect(changeTranslation(db, actorId, change)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  expect(translationChange.safeParse({ ...hello, text: ' ' }).success).toBe(
    false
  );
  expect((await listTranslations(all)).changes).toBe(0);
});

it('lets only one of two editors change the same text', async () => {
  // Both wait for the lock, one after the other: Vitest cannot import a mocked file twice at once.
  const waiting: Promise<void>[] = [];
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${option},0))`
    );
    for (const text of [hello.text, 'Moin {name}.']) {
      waiting.push(changeTranslation(db, actorId, { ...hello, text }));
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  });
  const results = await Promise.allSettled(waiting);
  expect(results.map(({ status }) => status).sort()).toEqual([
    'fulfilled',
    'rejected',
  ]);
  expect(
    results.find((result) => result.status === 'rejected')?.reason
  ).toMatchObject({ code: 'CONFLICT' });
});

it('finds a text by either language', async () => {
  expect((await listTranslations({ ...all, search: 'speich' })).total).toBe(1);
  expect((await listTranslations({ ...all, search: 'read' })).total).toBe(1);
  expect((await listTranslations({ ...all, search: 'none' })).total).toBe(0);
});

it('keeps serving the built texts when the database fails', async () => {
  runtime.db = undefined;
  try {
    expect(await withTranslationOverrides(locale, built)).toBe(built);
  } finally {
    runtime.db = db;
  }
});
