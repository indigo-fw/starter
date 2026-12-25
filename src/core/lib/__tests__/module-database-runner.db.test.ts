import { createPostgresClient } from '../infra/postgres';
import { prepareModuleDatabaseMigrations } from '../module/database-plan';
import {
  applyModuleDatabaseMigrations,
  assertModuleDatabaseReady,
  verifyModuleDatabaseHistory,
} from '../module/database-runner';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';

let client: ReturnType<typeof createPostgresClient<Record<string, never>>>;
const identities: string[] = [],
  tables: string[] = [];
beforeAll(() => {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('Disposable database required');
  const url = new URL(raw);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local database required');
  client = createPostgresClient(raw, { max: 4, onnotice: () => {} });
});
afterAll(async () => {
  if (!client) return;
  for (const table of tables) {
    if (!/^indigo_module_probe_[a-f0-9]{32}$/.test(table))
      throw new Error('Invalid probe cleanup path');
    await client.unsafe('DROP TABLE IF EXISTS public."' + table + '"');
  }
  const [metadata] = await client<
    { present: boolean }[]
  >`SELECT to_regclass('drizzle.indigo_module_migrations') IS NOT NULL AS present`;
  if (metadata?.present)
    await client`DELETE FROM drizzle.indigo_module_migrations WHERE module_id=ANY(${identities})`;
  await client.end();
});
async function fixture(
  run: (root: string, id: string, table: string) => Promise<void>
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'indigo-module-runner-'));
  const suffix = crypto.randomUUID().replaceAll('-', ''),
    id = 'core-fixture-' + suffix,
    table = 'indigo_module_probe_' + suffix;
  identities.push(id);
  tables.push(table);
  try {
    await run(root, id, table);
  } finally {
    const target = resolve(root);
    if (
      dirname(target) !== resolve(tmpdir()) ||
      !basename(target).startsWith('indigo-module-runner-')
    )
      throw new Error('Invalid module fixture cleanup');
    rmSync(target, { recursive: true, force: true });
  }
}
function version(root: string, owner: string, id: string, text: string) {
  const directory = join(root, 'src', owner, 'database');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, id + '.sql'), text);
  return {
    id,
    bytes: Buffer.byteLength(text),
    sha256: createHash('sha256').update(text).digest('hex'),
  };
}
function initial(root: string, id: string, table: string) {
  return version(
    root,
    id,
    '0001_initial',
    'CREATE TABLE public."' +
      table +
      '" (id uuid PRIMARY KEY, value integer NOT NULL); INSERT INTO public."' +
      table +
      '" VALUES (\'' +
      crypto.randomUUID() +
      "', 1);"
  );
}
async function value(table: string) {
  return (
    await client.unsafe<{ value: number }[]>(
      'SELECT value FROM public."' + table + '" LIMIT 2'
    )
  ).map((row) => row.value);
}
it('serializes concurrent applications and records one UUID receipt without duplicate SQL effects', async () =>
  fixture(async (root, id, table) => {
    const first = initial(root, id, table),
      plan = prepareModuleDatabaseMigrations(root, [
        { id, requires: [], migrations: [first] },
      ]);
    const results = await Promise.all([
      applyModuleDatabaseMigrations(client, plan),
      applyModuleDatabaseMigrations(client, plan),
    ]);
    expect(results.reduce((sum, result) => sum + result.applied, 0)).toBe(1);
    expect(results.reduce((sum, result) => sum + result.skipped, 0)).toBe(1);
    expect(await value(table)).toEqual([1]);
    const rows = await client<
      { id: string }[]
    >`SELECT id::text FROM drizzle.indigo_module_migrations WHERE module_id=${id} LIMIT 2`;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toMatch(/^[a-f0-9-]{36}$/);
  }));
it('appends a version, preserves the first receipt and makes replay a no-op', async () =>
  fixture(async (root, id, table) => {
    const first = initial(root, id, table);
    await applyModuleDatabaseMigrations(
      client,
      prepareModuleDatabaseMigrations(root, [
        { id, requires: [], migrations: [first] },
      ])
    );
    const second = version(
      root,
      id,
      '0002_increment',
      'UPDATE public."' + table + '" SET value=value+1;'
    );
    const plan = prepareModuleDatabaseMigrations(root, [
      { id, requires: [], migrations: [first, second] },
    ]);
    await verifyModuleDatabaseHistory(client, plan);
    expect(await value(table)).toEqual([1]);
    expect(await applyModuleDatabaseMigrations(client, plan)).toEqual({
      applied: 1,
      skipped: 1,
    });
    expect(await applyModuleDatabaseMigrations(client, plan)).toEqual({
      applied: 0,
      skipped: 2,
    });
    expect(await value(table)).toEqual([2]);
  }));
it('rolls back all pending SQL and receipts if a later version fails', async () =>
  fixture(async (root, id, table) => {
    const first = initial(root, id, table),
      second = version(
        root,
        id,
        '0002_failure',
        'SELECT no_such_indigo_module_function();'
      );
    await expect(
      applyModuleDatabaseMigrations(
        client,
        prepareModuleDatabaseMigrations(root, [
          { id, requires: [], migrations: [first, second] },
        ])
      )
    ).rejects.toThrow();
    const [probe] = await client<
      { present: boolean }[]
    >`SELECT to_regclass(${'public.' + table}) IS NOT NULL AS present`;
    expect(probe?.present).toBe(false);
    const rows =
      await client`SELECT migration_id FROM drizzle.indigo_module_migrations WHERE module_id=${id} LIMIT 2`;
    expect(rows).toHaveLength(0);
  }));
it('rejects changed applied SQL and missing history before executing pending effects', async () =>
  fixture(async (root, id, table) => {
    const first = initial(root, id, table);
    await applyModuleDatabaseMigrations(
      client,
      prepareModuleDatabaseMigrations(root, [
        { id, requires: [], migrations: [first] },
      ])
    );
    const changed = version(
      root,
      id,
      '0001_initial',
      'UPDATE public."' + table + '" SET value=999;'
    );
    const drift = prepareModuleDatabaseMigrations(root, [
      { id, requires: [], migrations: [changed] },
    ]);
    await expect(verifyModuleDatabaseHistory(client, drift)).rejects.toThrow(
      'checksum changed'
    );
    await expect(applyModuleDatabaseMigrations(client, drift)).rejects.toThrow(
      'checksum changed'
    );
    const second = version(
      root,
      id,
      '0002_missing_prefix',
      'UPDATE public."' + table + '" SET value=888;'
    );
    await expect(
      applyModuleDatabaseMigrations(
        client,
        prepareModuleDatabaseMigrations(root, [
          { id, requires: [], migrations: [second] },
        ])
      )
    ).rejects.toThrow('ordered prefix');
    await expect(
      applyModuleDatabaseMigrations(
        client,
        prepareModuleDatabaseMigrations(root, [
          { id, requires: [], migrations: [] },
        ])
      )
    ).rejects.toThrow('history was removed');
    expect(await value(table)).toEqual([1]);
  }));
it('leaves omitted modules and their database data intact', async () =>
  fixture(async (root, id, table) => {
    const first = initial(root, id, table);
    await applyModuleDatabaseMigrations(
      client,
      prepareModuleDatabaseMigrations(root, [
        { id, requires: [], migrations: [first] },
      ])
    );
    const other = 'core-other-' + crypto.randomUUID().replaceAll('-', '');
    identities.push(other);
    const second = version(root, other, '0001_initial', 'SELECT 1;');
    await applyModuleDatabaseMigrations(
      client,
      prepareModuleDatabaseMigrations(root, [
        { id: other, requires: [], migrations: [second] },
      ])
    );
    expect(await value(table)).toEqual([1]);
    expect(
      await client`SELECT migration_id FROM drizzle.indigo_module_migrations WHERE module_id=${id} LIMIT 2`
    ).toHaveLength(1);
  }));

it('readiness refuses pending and changed receipts without applying SQL', async () =>
  fixture(async (root, id, table) => {
    const first = initial(root, id, table);
    const plan = prepareModuleDatabaseMigrations(root, [
      { id, requires: [], migrations: [first] },
    ]);
    await expect(assertModuleDatabaseReady(client, plan)).rejects.toThrow(
      'migrations are pending'
    );
    const [probe] = await client<
      { present: boolean }[]
    >`SELECT to_regclass(${'public.' + table}) IS NOT NULL AS present`;
    expect(probe?.present).toBe(false);
    await applyModuleDatabaseMigrations(client, plan);
    await expect(
      assertModuleDatabaseReady(client, plan)
    ).resolves.toBeUndefined();
    const second = version(
      root,
      id,
      '0002_next',
      'UPDATE public."' + table + '" SET value=2;'
    );
    const next = prepareModuleDatabaseMigrations(root, [
      { id, requires: [], migrations: [first, second] },
    ]);
    await expect(assertModuleDatabaseReady(client, next)).rejects.toThrow(
      'migrations are pending'
    );
    expect(await value(table)).toEqual([1]);
    await client`UPDATE drizzle.indigo_module_migrations SET sha256=${'0'.repeat(64)} WHERE module_id=${id}`;
    await expect(assertModuleDatabaseReady(client, plan)).rejects.toThrow(
      'checksum changed'
    );
    expect(await value(table)).toEqual([1]);
  }));
