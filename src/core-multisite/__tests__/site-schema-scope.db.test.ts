import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createPostgresClient } from '@/core/lib/infra/postgres';
import type { DrizzleDB } from '@/server/db';

// A deliberately small pool: every scoped transaction and every unscoped
// query shares two connections, so a leaked search_path would be observed.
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

const id = crypto.randomUUID().replaceAll('-', '');
const SITE_A = 'site_scope_a_' + id;
const SITE_B = 'site_scope_b_' + id;
const TABLE = 'scope_probe_' + id;
let pool: ReturnType<typeof createPostgresClient>;
let admin: ReturnType<typeof createPostgresClient>;
let defaultPath: string;

async function scope() {
  return import('../lib/schema-manager');
}
/** Which schema an unqualified read of the probe table resolves to, and on which connection. */
async function whoAmI(executor: { execute: DrizzleDB['execute'] }) {
  const [row] = await executor.execute<{ owner: string; pid: number }>(
    sql.raw(`SELECT owner, pg_backend_pid() AS pid FROM "${TABLE}"`)
  );
  return row!;
}
async function currentPath(executor: { execute: DrizzleDB['execute'] }) {
  const [row] = await executor.execute<{ path: string }>(
    sql`SELECT current_setting('search_path') AS path`
  );
  return row!.path;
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
  pool = createPostgresClient(raw, { max: 2, onnotice: () => {} });
  runtime.db = drizzle(pool) as unknown as DrizzleDB;
  for (const [schema, owner] of [
    ['public', 'public'],
    [SITE_A, 'a'],
    [SITE_B, 'b'],
  ] as const) {
    if (schema !== 'public') await admin.unsafe(`CREATE SCHEMA "${schema}"`);
    await admin.unsafe(
      `CREATE TABLE "${schema}"."${TABLE}" (owner text NOT NULL)`
    );
    await admin.unsafe(
      `INSERT INTO "${schema}"."${TABLE}" (owner) VALUES ('${owner}')`
    );
  }
  defaultPath = await currentPath(runtime.db);
});

afterAll(async () => {
  if (admin) {
    if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('Invalid fixture id');
    await admin.unsafe(`DROP TABLE IF EXISTS public."${TABLE}"`);
    for (const schema of [SITE_A, SITE_B, 'site_unused_' + id])
      await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end({ timeout: 5 });
  }
  await pool?.end({ timeout: 5 });
});

describe('withSiteSchema on a shared pool', () => {
  it('keeps concurrent scopes on their own schema and never leaks into unscoped work', async () => {
    const { withSiteSchema } = await scope();
    const db = runtime.db!;
    const scoped = Array.from({ length: 40 }, (_, i) => {
      const [schema, owner] = i % 2 ? [SITE_B, 'b'] : [SITE_A, 'a'];
      return withSiteSchema(schema, async (tx) => {
        const first = await whoAmI(tx);
        // Hold the connection briefly so scopes and plain queries interleave.
        await tx.execute(sql`SELECT pg_sleep(${(i % 5) / 1000})`);
        const second = await whoAmI(tx);
        return { expected: owner, first, second };
      });
    });
    const plain = Array.from({ length: 40 }, () => whoAmI(db));
    const [scopedResults, plainResults] = await Promise.all([
      Promise.all(scoped),
      Promise.all(plain),
    ]);

    for (const r of scopedResults) {
      expect(r.first.owner).toBe(r.expected);
      expect(r.second.owner).toBe(r.expected);
      expect(r.second.pid).toBe(r.first.pid);
    }
    expect(new Set(plainResults.map((r) => r.owner))).toEqual(
      new Set(['public'])
    );
    // The pool really reused its two connections for both kinds of work.
    const scopedPids = new Set(scopedResults.map((r) => r.first.pid));
    const plainPids = new Set(plainResults.map((r) => r.pid));
    expect(scopedPids.size).toBeLessThanOrEqual(2);
    expect([...plainPids].some((pid) => scopedPids.has(pid))).toBe(true);

    // Afterwards every pooled connection is back on the default path.
    const after = await Promise.all(
      Array.from({ length: 10 }, async () => ({
        path: await currentPath(db),
        owner: (await whoAmI(db)).owner,
      }))
    );
    for (const r of after) {
      expect(r.path).toBe(defaultPath);
      expect(r.owner).toBe('public');
    }
  });

  it('shows the session-level SET it replaces leaking to the next caller', async () => {
    // What setSiteSearchPath did: SET on whichever pooled connection answered.
    const single = createPostgresClient(process.env.DATABASE_URL, {
      max: 1,
      onnotice: () => {},
    });
    try {
      await single.unsafe(`SET search_path TO "${SITE_A}", public`);
      const [leaked] = await single.unsafe(`SELECT owner FROM "${TABLE}"`);
      expect(leaked?.owner).toBe('a');
    } finally {
      await single.end({ timeout: 5 });
    }
    // The replacement on a one-connection pool: the next caller is unaffected.
    const { withSiteSchema } = await scope();
    const onePool = createPostgresClient(process.env.DATABASE_URL, {
      max: 1,
      onnotice: () => {},
    });
    try {
      const oneDb = drizzle(onePool) as unknown as DrizzleDB;
      expect(
        (await withSiteSchema(SITE_A, (tx) => whoAmI(tx), oneDb)).owner
      ).toBe('a');
      expect((await whoAmI(oneDb)).owner).toBe('public');
    } finally {
      await onePool.end({ timeout: 5 });
    }
  });

  it('ends the scope on a thrown error and on a failed statement', async () => {
    const { withSiteSchema } = await scope();
    const onePool = createPostgresClient(process.env.DATABASE_URL, {
      max: 1,
      onnotice: () => {},
    });
    try {
      const oneDb = drizzle(onePool) as unknown as DrizzleDB;
      await expect(
        withSiteSchema(
          SITE_B,
          async (tx) => {
            expect((await whoAmI(tx)).owner).toBe('b');
            throw new Error('synthetic failure');
          },
          oneDb
        )
      ).rejects.toThrow('synthetic failure');
      expect((await whoAmI(oneDb)).owner).toBe('public');

      await expect(
        withSiteSchema(
          SITE_B,
          (tx) => tx.execute(sql.raw('SELECT * FROM "missing_' + id + '"')),
          oneDb
        )
      ).rejects.toThrow();
      expect(await currentPath(oneDb)).toBe(defaultPath);
      expect((await whoAmI(oneDb)).owner).toBe('public');
    } finally {
      await onePool.end({ timeout: 5 });
    }
  });

  it('restores the outer path when nested in a transaction, including after a failed scope', async () => {
    const { withSiteSchema } = await scope();
    const seen = await runtime.db!.transaction(async (outer) => {
      const before = (await whoAmI(outer)).owner;
      const inside = await withSiteSchema(
        SITE_A,
        async (tx) => (await whoAmI(tx)).owner,
        outer
      );
      const between = (await whoAmI(outer)).owner;
      await withSiteSchema(
        SITE_B,
        async () => {
          throw new Error('nested failure');
        },
        outer
      ).catch(() => {});
      const after = (await whoAmI(outer)).owner;
      return { before, inside, between, after };
    });
    expect(seen).toEqual({
      before: 'public',
      inside: 'a',
      between: 'public',
      after: 'public',
    });
  });

  it('still resolves shared tables from public inside a scope', async () => {
    const { withSiteSchema } = await scope();
    // regclass text is printed relative to the search_path, so compare owners.
    const owner = (name: string) =>
      `(SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass('${name}'))`;
    const resolved = await withSiteSchema(SITE_A, async (tx) => {
      const [row] = await tx.execute<{ shared: string; site: string }>(
        sql.raw(
          `SELECT ${owner('"user"')} AS shared, ${owner(`"${TABLE}"`)} AS site`
        )
      );
      return row!;
    });
    expect(resolved).toEqual({ shared: 'public', site: SITE_A });
  });

  it('fails closed on invalid names and on a missing schema', async () => {
    const { withSiteSchema } = await scope();
    const fn = vi.fn(async () => 'ran');
    for (const name of [
      'public',
      'site_A',
      'site_x", public; --',
      'site_x;DROP',
    ])
      await expect(withSiteSchema(name, fn)).rejects.toThrow(
        /Invalid schema name/
      );
    await expect(withSiteSchema('site_unused_' + id, fn)).rejects.toThrow(
      /Site schema not found/
    );
    expect(fn).not.toHaveBeenCalled();
    expect((await whoAmI(runtime.db!)).owner).toBe('public');
  });
});
