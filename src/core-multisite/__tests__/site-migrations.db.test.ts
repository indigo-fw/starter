import type { SiteMigrationSet } from '../lib/site-migrations';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createPostgresClient } from '@/core/lib/infra/postgres';
import type { DrizzleDB } from '@/server/db';

// Real pool with several connections so concurrent runners really overlap.
const runtime = vi.hoisted(() => ({ db: undefined as DrizzleDB | undefined }));
vi.mock('@/server/db', () => ({
  get db() {
    if (!runtime.db) throw new Error('Missing synthetic DB');
    return runtime.db;
  },
}));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const id = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
const schema = (name: string) => `site_mig_${id}_${name}`;
const SCHEMAS = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(schema);
let pool: ReturnType<typeof createPostgresClient>;
let admin: ReturnType<typeof createPostgresClient>;
let set: SiteMigrationSet;
let siteDir: string;
const userId = 'site-mig-user-' + id;

const lib = async () => ({
  ...(await import('../lib/schema-manager')),
  ...(await import('../lib/site-migrations')),
});

/** Everything in public a site migration must never change. */
async function publicFingerprint() {
  const [row] = await admin.unsafe(`SELECT
    (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public')::int AS relations,
    (SELECT count(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND a.attnum > 0)::int AS columns,
    (SELECT count(*) FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace WHERE n.nspname = 'public')::int AS constraints,
    (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND NOT t.tgisinternal)::int AS triggers,
    (SELECT md5(string_agg(p.proname || md5(p.prosrc), ',' ORDER BY p.proname, p.oid)) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public') AS functions`);
  return row;
}
async function tablesOf(name: string) {
  const rows = await admin.unsafe(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY 1`,
    [name]
  );
  return rows.map((r) => r.table_name as string);
}
async function count(qualified: string, where = 'true') {
  const [row] = await admin.unsafe(
    `SELECT count(*)::int AS n FROM ${qualified} WHERE ${where}`
  );
  return row!.n as number;
}

beforeAll(async () => {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('Disposable database required');
  const url = new URL(raw);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local database required');
  admin = createPostgresClient(raw, { max: 1, onnotice: () => {} });
  pool = createPostgresClient(raw, { max: 6, onnotice: () => {} });
  runtime.db = drizzle(pool) as unknown as DrizzleDB;
  // Generate the per-site set from this repository's real shared history.
  siteDir = mkdtempSync(path.join(tmpdir(), 'site-migrations-'));
  const { generateSiteMigrations } =
    await import('../lib/site-migrations-generate');
  const generated = await generateSiteMigrations({ siteDir });
  expect(generated.status).toBe('generated');
  set = (await lib()).readSiteMigrations(siteDir);
}, 120_000);

afterAll(async () => {
  if (admin) {
    if (!/^[0-9a-f]{12}$/.test(id)) throw new Error('Invalid fixture id');
    for (const name of SCHEMAS)
      await admin.unsafe(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    await admin.unsafe(`DELETE FROM "user" WHERE id = $1`, [userId]);
    await admin.unsafe(`DELETE FROM cms_user_write_fences WHERE user_id = $1`, [
      userId,
    ]);
    await admin.end({ timeout: 5 });
  }
  await pool?.end({ timeout: 5 });
  if (siteDir) rmSync(siteDir, { recursive: true, force: true });
});

describe('per-site migrations on PostgreSQL', () => {
  it('creates every per-site table, links it correctly and leaves public untouched', async () => {
    const { createSiteSchema } = await lib();
    const before = await publicFingerprint();
    await createSiteSchema(SCHEMAS[0]!, { set });
    expect(await publicFingerprint()).toEqual(before);
    expect(await tablesOf(SCHEMAS[0]!)).toEqual(
      [...set.tables, '__indigo_site_migrations'].sort()
    );
    const links = await admin.unsafe(
      `SELECT c.relname AS from_table, tc.relname AS to_table, tn.nspname AS to_schema
       FROM pg_constraint k
       JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_class tc ON tc.oid = k.confrelid
       JOIN pg_namespace tn ON tn.oid = tc.relnamespace
       WHERE k.contype = 'f' AND n.nspname = $1`,
      [SCHEMAS[0]]
    );
    expect(links.length).toBeGreaterThan(0);
    for (const link of links)
      expect(link.to_schema).toBe(
        set.tables.includes(link.to_table) ? SCHEMAS[0] : 'public'
      );
    expect(
      links.some((l) => l.to_schema === 'public' && l.to_table === 'user')
    ).toBe(true);
    expect(links.some((l) => l.to_schema === SCHEMAS[0])).toBe(true);
    const journal = await admin.unsafe(
      `SELECT tag FROM "${SCHEMAS[0]}".__indigo_site_migrations ORDER BY tag`
    );
    expect(journal.map((r) => r.tag)).toEqual(set.migrations.map((m) => m.tag));
  });

  it('keeps site data apart and enforces foreign keys inside the site and to shared users', async () => {
    const { createSiteSchema, withSiteSchema } = await lib();
    const [a, b] = SCHEMAS as [string, string];
    await createSiteSchema(b, { set });
    await admin.unsafe(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'Synthetic author', $2)`,
      [userId, `${userId}@example.test`]
    );
    const slug = 'site-mig-' + id;
    const postId = await withSiteSchema(a, async (tx) => {
      const [post] = await tx.execute<{ id: string }>(
        sql`INSERT INTO cms_posts (type, status, lang, slug, title, author_id)
            VALUES (1, 1, 'en', ${slug}, 'Site post', ${userId}) RETURNING id`
      );
      await tx.execute(
        sql`INSERT INTO cms_post_attachments (post_id, filename, filepath, file_type, mime_type, file_size)
            VALUES (${post!.id}, 'a.png', '/a.png', 1, 'image/png', 1)`
      );
      return post!.id;
    });
    expect(await count(`"${a}".cms_posts`, `slug = '${slug}'`)).toBe(1);
    expect(await count(`"${b}".cms_posts`, `slug = '${slug}'`)).toBe(0);
    expect(await count('public.cms_posts', `slug = '${slug}'`)).toBe(0);

    // A site foreign key points at its own site, never at another site's row.
    await expect(
      withSiteSchema(b, (tx) =>
        tx.execute(
          sql`INSERT INTO cms_post_attachments (post_id, filename, filepath, file_type, mime_type, file_size)
              VALUES (${postId}, 'b.png', '/b.png', 1, 'image/png', 1)`
        )
      )
    ).rejects.toThrow();

    // Shared user deletion reaches site rows through the cross-schema key.
    await admin.unsafe(`DELETE FROM "user" WHERE id = $1`, [userId]);
    expect(
      await count(`"${a}".cms_posts`, `slug = '${slug}' AND author_id IS NULL`)
    ).toBe(1);

    // Cascades stay inside the site.
    await admin.unsafe(`DELETE FROM "${a}".cms_posts WHERE id = $1`, [postId]);
    expect(
      await count(`"${a}".cms_post_attachments`, `post_id = '${postId}'`)
    ).toBe(0);
  });

  it('migrates concurrently with each migration applied exactly once', async () => {
    const { createSiteSchema } = await lib();
    const [, , c, d, e] = SCHEMAS as string[];
    const results = await Promise.allSettled([
      createSiteSchema(c!, { set }),
      createSiteSchema(c!, { set }),
      createSiteSchema(c!, { set }),
      createSiteSchema(d!, { set }),
      createSiteSchema(e!, { set }),
    ]);
    expect(results.map((r) => r.status)).toEqual(Array(5).fill('fulfilled'));
    for (const name of [c, d, e]) {
      expect(await tablesOf(name!)).toHaveLength(set.tables.length + 1);
      const rows = await admin.unsafe(
        `SELECT tag, count(*)::int AS n FROM "${name}".__indigo_site_migrations GROUP BY tag`
      );
      expect(rows.map((r) => r.n)).toEqual(set.migrations.map(() => 1));
    }
  });

  it('rolls back completely and refuses unsafe or edited history', async () => {
    const { createSiteSchema, runSiteMigrations } = await lib();
    const [a, , , , , f] = SCHEMAS as string[];
    const before = await publicFingerprint();

    const broken: SiteMigrationSet = {
      ...set,
      migrations: [
        ...set.migrations,
        {
          tag: '9999_broken',
          hash: 'synthetic',
          statements: [
            'ALTER TABLE "indigo_site"."cms_posts" ADD COLUMN "x" no_such_type',
          ],
        },
      ],
    };
    await expect(createSiteSchema(f!, { set: broken })).rejects.toThrow();
    const [gone] = await admin.unsafe(`SELECT to_regnamespace($1) AS ns`, [f]);
    expect(gone!.ns).toBeNull();

    const unsafe: SiteMigrationSet = {
      ...set,
      migrations: [
        ...set.migrations,
        {
          tag: '9999_unsafe',
          hash: 'synthetic',
          statements: [
            'ALTER TABLE "indigo_site"."cms_posts" ADD COLUMN "x" text; ALTER TABLE "public"."user" ADD COLUMN "x" text',
          ],
        },
      ],
    };
    await expect(runSiteMigrations(a!, { set: unsafe })).rejects.toThrow(
      /only reference public/
    );
    expect(await publicFingerprint()).toEqual(before);

    const journal = `"${a}".__indigo_site_migrations`;
    const first = set.migrations[0]!.tag;
    await admin.unsafe(`UPDATE ${journal} SET hash = 'edited' WHERE tag = $1`, [
      first,
    ]);
    await expect(runSiteMigrations(a!, { set })).rejects.toThrow(
      /different version/
    );
    await admin.unsafe(`UPDATE ${journal} SET hash = $2 WHERE tag = $1`, [
      first,
      set.migrations[0]!.hash,
    ]);
    await admin.unsafe(
      `INSERT INTO ${journal} (tag, hash) VALUES ('9998_unknown', 'x')`
    );
    await expect(runSiteMigrations(a!, { set })).rejects.toThrow(
      /does not know/
    );
    await admin.unsafe(`DELETE FROM ${journal} WHERE tag = '9998_unknown'`);
    expect((await runSiteMigrations(a!, { set })).applied).toEqual([]);
  });

  it('upgrades existing sites in order, including through migrateAllSiteSchemas', async () => {
    const { migrateAllSiteSchemas, runSiteMigrations } = await lib();
    const [a, b] = SCHEMAS as [string, string];
    const upgraded: SiteMigrationSet = {
      ...set,
      migrations: [
        ...set.migrations,
        {
          tag: '9000_probe',
          hash: 'synthetic-probe',
          statements: [
            'ALTER TABLE "indigo_site"."cms_posts" ADD COLUMN "probe" text',
          ],
        },
      ],
    };
    expect((await runSiteMigrations(a, { set: upgraded })).applied).toEqual([
      '9000_probe',
    ]);
    expect((await runSiteMigrations(a, { set: upgraded })).applied).toEqual([]);
    const probe = async (name: string) =>
      (
        await admin.unsafe(
          `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'cms_posts' AND column_name = 'probe'`,
          [name]
        )
      )[0]!.n;
    expect(await probe(a)).toBe(1);
    expect(await probe('public')).toBe(0);

    // The module's sites table is not installed in this repository; provide
    // the one column migrateAllSiteSchemas reads, only for this test.
    const [exists] = await admin.unsafe(
      `SELECT to_regclass('public.sites') AS t`
    );
    if (exists!.t) return;
    await admin.unsafe(
      `CREATE TABLE public.sites (schema_name varchar(110) NOT NULL)`
    );
    try {
      await admin.unsafe(`INSERT INTO public.sites VALUES ($1), ($2)`, [a, b]);
      expect(await migrateAllSiteSchemas({ set: upgraded })).toEqual({
        succeeded: 2,
        failed: 0,
      });
      expect(await probe(b)).toBe(1);
    } finally {
      await admin.unsafe(`DROP TABLE public.sites`);
    }
  });

  it('mirrors public triggers onto the site copies', async () => {
    const { createSiteSchema, withSiteSchema } = await lib();
    const g = SCHEMAS[6]!;
    const { applySearchTriggers } =
      await import('@/core/lib/infra/search-triggers');
    const [had] = await admin.unsafe(
      `SELECT to_regproc('public.cms_ts_config') AS lang, to_regproc('public.cms_posts_search_vector_update') AS fn`
    );
    await applySearchTriggers(admin, [
      {
        table: 'cms_posts',
        functionName: 'cms_posts_search_vector_update',
        triggerName: 'cms_posts_search_vector_trigger',
        langSource: { column: 'lang' },
        columns: [
          { name: 'title', weight: 'A' },
          { name: 'content', weight: 'B', stripHtml: true },
        ],
      },
    ]);
    try {
      await createSiteSchema(g, { set });
      const [trigger] = await admin.unsafe(
        `SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = 'cms_posts' AND t.tgname = 'cms_posts_search_vector_trigger'`,
        [g]
      );
      expect(trigger!.n).toBe(1);
      const vector = await withSiteSchema(g, async (tx) => {
        const [row] = await tx.execute<{ v: string | null }>(
          sql`INSERT INTO cms_posts (type, status, lang, slug, title, content)
              VALUES (1, 1, 'en', 'searchable', 'Searchable headline', '<p>body</p>')
              RETURNING search_vector::text AS v`
        );
        return row!.v;
      });
      expect(vector).toContain('headlin');
    } finally {
      // Site triggers depend on the shared public functions, so the site
      // schema has to go before those functions can be dropped.
      await admin.unsafe(`DROP SCHEMA IF EXISTS "${g}" CASCADE`);
      await admin.unsafe(
        `DROP TRIGGER IF EXISTS cms_posts_search_vector_trigger ON public.cms_posts`
      );
      if (!had!.fn)
        await admin.unsafe(
          `DROP FUNCTION IF EXISTS public.cms_posts_search_vector_update()`
        );
      if (!had!.lang)
        await admin.unsafe(
          `DROP FUNCTION IF EXISTS public.cms_ts_config(text)`
        );
    }
  });
});
