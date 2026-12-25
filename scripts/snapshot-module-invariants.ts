/** Schema metadata only, from a freshly migrated disposable local database. Never connects to application/source databases. */
import { createPostgresClient } from '../src/core/lib/infra/postgres';
import type { ModuleConfig } from '../src/core/lib/module/module-config';
import { REGISTRY } from './indigo/registry';
import { getTableName, is } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { PgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (process.argv.length !== 2)
  throw new Error('This inventory accepts no database or output overrides');
const root = process.cwd(),
  owners = new Map<string, string>();
async function schema(
  owner: string,
  path: string,
  fallback = false
): Promise<void> {
  const target = existsSync(path + '.ts')
    ? path + '.ts'
    : join(path, 'index.ts');
  if (!existsSync(target))
    throw new Error('Schema declaration missing: ' + owner);
  const exported: Record<string, unknown> = await import(
    pathToFileURL(target).href
  );
  for (const value of Object.values(exported)) {
    if (!is(value, PgTable)) continue;
    const table = getTableName(value),
      previous = owners.get(table);
    if (fallback && previous) continue;
    if (previous && previous !== owner)
      throw new Error('Conflicting module table ownership: ' + table);
    owners.set(table, owner);
  }
}
const available: string[] = [];
for (const entry of REGISTRY) {
  const path = join(root, 'src', entry.id, 'module.config.ts');
  if (!existsSync(path)) continue;
  const imported: { default: ModuleConfig } = await import(
    pathToFileURL(path).href
  );
  if (imported.default.id !== entry.id)
    throw new Error('Module identity mismatch');
  available.push(entry.id);
  for (const reference of imported.default.schema) {
    if (!reference.startsWith('@/' + entry.id + '/'))
      throw new Error('Schema is not owned by its module: ' + entry.id);
    await schema(entry.id, resolve(root, 'src', reference.slice(2)));
  }
}
for (const file of readdirSync(join(root, 'src/server/db/schema')).sort())
  if (file.endsWith('.ts') && file !== 'index.ts')
    await schema(
      'core',
      join(root, 'src/server/db/schema', file.slice(0, -3)),
      true
    );
const address = new URL(
  process.env.TEST_DB_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres'
);
if (
  !['postgres:', 'postgresql:'].includes(address.protocol) ||
  !['localhost', '127.0.0.1', '[::1]'].includes(address.hostname) ||
  address.pathname !== '/postgres'
)
  throw new Error('Local postgres admin database required');
const name =
  'indigo_test_inventory_' +
  crypto.randomUUID().replaceAll('-', '').slice(0, 24);
if (!/^indigo_test_inventory_[a-f0-9]{24}$/.test(name))
  throw new Error('Invalid disposable database identity');
const admin = createPostgresClient(address.toString(), {
  max: 1,
  onnotice: () => {},
});
let created = false,
  target:
    ReturnType<typeof createPostgresClient<Record<string, never>>> | undefined;
try {
  await admin.unsafe('CREATE DATABASE "' + name + '"');
  created = true;
  address.pathname = '/' + name;
  target = createPostgresClient(address.toString(), {
    max: 1,
    onnotice: () => {},
  });
  const migrations = readMigrationFiles({ migrationsFolder: 'drizzle' });
  await migrate(drizzle(target), { migrationsFolder: 'drizzle' });
  const receipts = await target<
    { hash: string; created_at: string }[]
  >`SELECT hash,created_at::text FROM drizzle.__drizzle_migrations ORDER BY created_at`;
  if (
    receipts.length !== migrations.length ||
    receipts.some(
      (row, index) =>
        row.hash !== migrations[index]?.hash ||
        row.created_at !== String(migrations[index]?.folderMillis)
    )
  )
    throw new Error('Disposable migration receipt mismatch');
  const tables = await target<
    { name: string }[]
  >`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p') ORDER BY c.relname LIMIT 1025`;
  const functions = await target<
    { oid: string; name: string; arguments: string; definition: string }[]
  >`SELECT p.oid::text,p.proname AS name,pg_get_function_identity_arguments(p.oid) AS arguments,pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.prokind='f' AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e') ORDER BY p.proname,p.oid LIMIT 1025`;
  const triggers = await target<
    {
      name: string;
      table_name: string;
      function_id: string;
      enabled: string;
      definition: string;
    }[]
  >`SELECT t.tgname AS name,c.relname AS table_name,t.tgfoid::text AS function_id,t.tgenabled AS enabled,pg_get_triggerdef(t.oid,false) AS definition FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal ORDER BY c.relname,t.tgname LIMIT 4097`;
  const constraints = await target<
    { name: string; table_name: string; type: string; definition: string }[]
  >`SELECT con.conname AS name,c.relname AS table_name,con.contype AS type,pg_get_constraintdef(con.oid,false) AS definition FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' ORDER BY c.relname,con.conname LIMIT 10001`;
  const indexes = await target<
    { name: string; table_name: string; definition: string }[]
  >`SELECT idx.relname AS name,t.relname AS table_name,pg_get_indexdef(i.indexrelid) AS definition FROM pg_index i JOIN pg_class idx ON idx.oid=i.indexrelid JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public' AND NOT EXISTS(SELECT 1 FROM pg_constraint con WHERE con.conindid=i.indexrelid AND con.contype IN ('p','u','x')) ORDER BY t.relname,idx.relname LIMIT 10001`;
  if (
    tables.length > 1024 ||
    functions.length > 1024 ||
    triggers.length > 4096 ||
    constraints.length > 10000 ||
    indexes.length > 10000
  )
    throw new Error('Schema inventory limit exceeded');
  const owned = <T extends { table_name: string }>(rows: T[]) =>
    rows.map((row) => ({ ...row, owner: owners.get(row.table_name) ?? null }));
  const output = join(
    tmpdir(),
    'indigo-module-invariants-' + crypto.randomUUID() + '.json'
  );
  writeFileSync(
    output,
    JSON.stringify(
      {
        version: 1,
        source: 'fresh-local-drizzle-schema-only',
        migrationHashes: migrations.map((item) => item.hash),
        availableModules: available,
        tables: tables.map((row) => ({
          ...row,
          owner: owners.get(row.name) ?? null,
        })),
        functions,
        triggers: owned(triggers),
        constraints: owned(constraints),
        indexes: owned(indexes),
      },
      null,
      2
    ) + '\n'
  );
  console.log(
    JSON.stringify({
      path: output,
      migrations: migrations.length,
      tables: tables.length,
      functions: functions.length,
      triggers: triggers.length,
      constraints: constraints.length,
      indexes: indexes.length,
      unownedTables: tables
        .filter((row) => !owners.has(row.name))
        .map((row) => row.name),
      customerRowsRead: 0,
    })
  );
} finally {
  await target?.end({ timeout: 5 });
  if (created) {
    await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=${name} AND pid<>pg_backend_pid()`;
    await admin.unsafe('DROP DATABASE "' + name + '"');
  }
  await admin.end({ timeout: 5 });
}
