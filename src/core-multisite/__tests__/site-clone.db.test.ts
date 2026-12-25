import type { SiteMigrationSet } from '../lib/site-migrations';
import { drizzle } from 'drizzle-orm/postgres-js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createPostgresClient } from '@/core/lib/infra/postgres';
import type { DrizzleDB } from '@/server/db';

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
const schema = (name: string) => `site_clone_${id}_${name}`;
const SOURCE = schema('src');
const TARGETS = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(schema);
let pool: ReturnType<typeof createPostgresClient>;
let admin: ReturnType<typeof createPostgresClient>;
let set: SiteMigrationSet;
let siteDir: string;

const lib = () => import('../lib/schema-manager');
const exists = async (name: string) =>
  (
    await admin.unsafe(`SELECT to_regnamespace($1) IS NOT NULL AS e`, [name])
  )[0]!.e as boolean;
/** Row content of every per-site table, order-independent. */
async function contents(name: string) {
  const out: Record<string, string> = {};
  for (const table of set.tables) {
    const [row] = await admin.unsafe(
      `SELECT count(*)::int AS n, coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS h FROM "${name}"."${table}" t`
    );
    out[table] = `${row!.n}:${row!.h}`;
  }
  return out;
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
  siteDir = mkdtempSync(path.join(tmpdir(), 'site-clone-'));
  const { generateSiteMigrations } =
    await import('../lib/site-migrations-generate');
  await generateSiteMigrations({ siteDir });
  const { readSiteMigrations } = await import('../lib/site-migrations');
  set = readSiteMigrations(siteDir);

  // A source site whose child tables sort before their parents by name:
  // cms_author_relationships < cms_authors, cms_menu_items < cms_menus,
  // cms_post_attachments < cms_posts. The old name-order copy failed here.
  await (await lib()).createSiteSchema(SOURCE, { set });
  const s = `"${SOURCE}"`;
  await admin.unsafe(`
    WITH p AS (INSERT INTO ${s}.cms_posts (type, status, lang, slug, title, content)
               VALUES (1, 1, 'en', 'first', 'First', '<p>one</p>'), (1, 1, 'en', 'second', 'Second', '')
               RETURNING id, slug)
    INSERT INTO ${s}.cms_post_attachments (post_id, filename, filepath, file_type, mime_type, file_size)
    SELECT id, slug || '.png', '/' || slug || '.png', 1, 'image/png', 10 FROM p`);
  await admin.unsafe(`
    WITH a AS (INSERT INTO ${s}.cms_authors (name, slug) VALUES ('Author', 'author') RETURNING id)
    INSERT INTO ${s}.cms_author_relationships (object_id, author_id, content_type)
    SELECT p.id, a.id, 'post' FROM a, ${s}.cms_posts p`);
  await admin.unsafe(`
    WITH m AS (INSERT INTO ${s}.cms_menus (name, slug) VALUES ('Main', 'main') RETURNING id)
    INSERT INTO ${s}.cms_menu_items (menu_id, label) SELECT id, 'Home' FROM m`);
  await admin.unsafe(`
    WITH d AS (INSERT INTO ${s}.cms_custom_field_definitions (name, slug, field_type, content_types)
               VALUES ('Mood', 'mood', 'text', '["post"]') RETURNING id)
    INSERT INTO ${s}.cms_custom_field_values (field_definition_id, content_type, content_id)
    SELECT d.id, 'post', p.id FROM d, ${s}.cms_posts p`);
}, 120_000);

afterAll(async () => {
  if (admin) {
    if (!/^[0-9a-f]{12}$/.test(id)) throw new Error('Invalid fixture id');
    for (const name of [SOURCE, ...TARGETS])
      await admin.unsafe(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    await admin.end({ timeout: 5 });
  }
  await pool?.end({ timeout: 5 });
  if (siteDir) rmSync(siteDir, { recursive: true, force: true });
});

describe('cloneSiteSchema on PostgreSQL', () => {
  it('copies every per-site table, parents first, with identical rows and history', async () => {
    const { cloneSiteSchema } = await lib();
    const before = await contents(SOURCE);
    const { tables } = await cloneSiteSchema(SOURCE, TARGETS[0]!, { set });

    const order = tables.map((t) => t.table);
    expect([...order].sort()).toEqual([...set.tables].sort());
    for (const [child, parent] of [
      ['cms_author_relationships', 'cms_authors'],
      ['cms_menu_items', 'cms_menus'],
      ['cms_post_attachments', 'cms_posts'],
      ['cms_custom_field_values', 'cms_custom_field_definitions'],
    ])
      expect(order.indexOf(parent!)).toBeLessThan(order.indexOf(child!));
    expect(tables.find((t) => t.table === 'cms_post_attachments')?.rows).toBe(
      2
    );

    expect(await contents(TARGETS[0]!)).toEqual(before);
    expect(await contents(SOURCE)).toEqual(before);
    const journal = async (name: string) =>
      (
        await admin.unsafe(
          `SELECT tag, hash FROM "${name}".__indigo_site_migrations ORDER BY tag`
        )
      ).map((r) => `${r.tag}:${r.hash}`);
    expect(await journal(TARGETS[0]!)).toEqual(await journal(SOURCE));
    // The copy is independent of the source.
    await admin.unsafe(`DELETE FROM "${TARGETS[0]}".cms_posts`);
    expect((await contents(SOURCE)).cms_posts).toBe(before.cms_posts);
  });

  it('refuses unsafe clones without creating anything', async () => {
    const { cloneSiteSchema } = await lib();
    const target = TARGETS[1]!;
    await expect(cloneSiteSchema(SOURCE, SOURCE, { set })).rejects.toThrow(
      /into itself/
    );
    await expect(cloneSiteSchema(SOURCE, 'public', { set })).rejects.toThrow(
      /Invalid schema name/
    );
    await expect(
      cloneSiteSchema(schema('missing'), target, { set })
    ).rejects.toThrow(/Source site schema not found/);
    await expect(cloneSiteSchema(SOURCE, TARGETS[0]!, { set })).rejects.toThrow(
      /Target site schema already exists/
    );

    const ahead: SiteMigrationSet = {
      ...set,
      migrations: [
        ...set.migrations,
        {
          tag: '9000_probe',
          hash: 'probe',
          statements: [
            'ALTER TABLE "indigo_site"."cms_posts" ADD COLUMN "probe" text',
          ],
        },
      ],
    };
    await expect(
      cloneSiteSchema(SOURCE, target, { set: ahead })
    ).rejects.toThrow(/not on the current per-site migrations/);

    await admin.unsafe(`CREATE TABLE "${SOURCE}".hand_made (id int)`);
    try {
      await expect(cloneSiteSchema(SOURCE, target, { set })).rejects.toThrow(
        /tables outside the per-site set, refusing to clone: hand_made/
      );
    } finally {
      await admin.unsafe(`DROP TABLE "${SOURCE}".hand_made`);
    }
    expect(await exists(target)).toBe(false);
  });

  it('rolls back the whole clone, schema included, when a table cannot be copied', async () => {
    const { cloneSiteSchema } = await lib();
    const target = TARGETS[2]!;
    const s = `"${SOURCE}"`;
    // An orphan the source accepted under a NOT VALID key; the clone's
    // validated key refuses it half way through the copy.
    const [fk] = await admin.unsafe(
      `SELECT conname, pg_get_constraintdef(k.oid) AS def FROM pg_constraint k
       JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = 'cms_post_attachments' AND k.contype = 'f' AND pg_get_constraintdef(k.oid) LIKE '%cms_posts%'`,
      [SOURCE]
    );
    await admin.unsafe(
      `ALTER TABLE ${s}.cms_post_attachments DROP CONSTRAINT "${fk!.conname}"`
    );
    await admin.unsafe(
      `INSERT INTO ${s}.cms_post_attachments (post_id, filename, filepath, file_type, mime_type, file_size)
       VALUES (gen_random_uuid(), 'orphan.png', '/orphan.png', 1, 'image/png', 1)`
    );
    await admin.unsafe(
      `ALTER TABLE ${s}.cms_post_attachments ADD CONSTRAINT "${fk!.conname}" ${fk!.def} NOT VALID`
    );
    try {
      const failure = await cloneSiteSchema(SOURCE, target, { set }).then(
        () => null,
        (error: Error & { cause?: Error }) => error
      );
      // Drizzle wraps the driver error; the cause is the violated key.
      expect(failure?.cause?.message ?? '').toMatch(/foreign key/i);
      expect(await exists(target)).toBe(false);
    } finally {
      await admin.unsafe(
        `DELETE FROM ${s}.cms_post_attachments WHERE filename = 'orphan.png'`
      );
      await admin.unsafe(
        `ALTER TABLE ${s}.cms_post_attachments VALIDATE CONSTRAINT "${fk!.conname}"`
      );
    }
  });

  it('reads one consistent snapshot while the source keeps changing', async () => {
    const { cloneSiteSchema } = await lib();
    const target = TARGETS[3]!;
    let stop = false;
    let written = 0;
    // A post and its attachment committed together, as fast as possible.
    const writer = (async () => {
      while (!stop) {
        await admin.unsafe(`
          WITH p AS (INSERT INTO "${SOURCE}".cms_posts (type, status, lang, slug, title)
                     VALUES (1, 1, 'en', 'live-' || gen_random_uuid(), 'Live') RETURNING id)
          INSERT INTO "${SOURCE}".cms_post_attachments (post_id, filename, filepath, file_type, mime_type, file_size)
          SELECT id, 'live.png', '/live.png', 1, 'image/png', 1 FROM p`);
        written++;
      }
    })();
    try {
      // Let the writer get going, then clone repeatedly while it runs.
      while (written < 5) await new Promise((r) => setTimeout(r, 5));
      const { tables } = await cloneSiteSchema(SOURCE, target, { set });
      const rows = Object.fromEntries(tables.map((t) => [t.table, t.rows]));
      // Every live post came with exactly one attachment; a mixed snapshot
      // would break this or fail the foreign key.
      const [counts] = await admin.unsafe(
        `SELECT (SELECT count(*) FROM "${target}".cms_posts WHERE slug LIKE 'live-%')::int AS posts,
                (SELECT count(*) FROM "${target}".cms_post_attachments WHERE filename = 'live.png')::int AS files`
      );
      expect(counts!.posts).toBe(counts!.files);
      expect(rows.cms_posts).toBe(2 + counts!.posts);
    } finally {
      stop = true;
      await writer;
      await admin.unsafe(
        `DELETE FROM "${SOURCE}".cms_posts WHERE slug LIKE 'live-%'`
      );
    }
    expect(written).toBeGreaterThan(5);
  });

  it('serialises concurrent clones into the same target: one wins, the rest refuse', async () => {
    const { cloneSiteSchema } = await lib();
    const target = TARGETS[4]!;
    const results = await Promise.allSettled([
      cloneSiteSchema(SOURCE, target, { set }),
      cloneSiteSchema(SOURCE, target, { set }),
      cloneSiteSchema(SOURCE, target, { set }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results.filter((r) => r.status === 'rejected'))
      expect(String((r as PromiseRejectedResult).reason)).toMatch(
        /already exists/
      );
    expect(await contents(target)).toEqual(await contents(SOURCE));
  });
});
