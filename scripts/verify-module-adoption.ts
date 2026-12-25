/** Proves owned SQL adoption, missing object installation and rollback. Disposable local schema only. */
import { createPostgresClient } from '../src/core/lib/infra/postgres';
import { prepareModuleDatabaseMigrations } from '../src/core/lib/module/database-plan';
import { applyModuleDatabaseMigrations } from '../src/core/lib/module/database-runner';
import { verifyDatabaseInvariants } from '../src/core/lib/module/testing/database-invariants';
import { MODULE_DATABASE_DEFINITIONS } from '../src/generated/module-database';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { z } from 'zod';

if (process.argv.length !== 2)
  throw new Error('This proof accepts no arguments');
const plan = prepareModuleDatabaseMigrations(
  process.cwd(),
  MODULE_DATABASE_DEFINITIONS
);
const address = new URL(
  process.env.TEST_DB_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres'
);
if (
  !['postgres:', 'postgresql:'].includes(address.protocol) ||
  !['localhost', '127.0.0.1', '[::1]'].includes(address.hostname) ||
  address.pathname !== '/postgres'
)
  throw new Error('Proof requires a local postgres admin database');
const name =
  'indigo_test_owned_adoption_' + crypto.randomUUID().replaceAll('-', '');
const admin = createPostgresClient(address.href, {
  max: 1,
  connect_timeout: 5,
  onnotice: () => {},
});
const database = new URL(address.href);
database.pathname = '/' + name;
let client: ReturnType<typeof createPostgresClient> | undefined;
let created = false;
try {
  await admin.unsafe('CREATE DATABASE "' + name + '"');
  created = true;
  client = createPostgresClient(database.href, {
    max: 1,
    onnotice: () => {},
    connection: { statement_timeout: 10000, lock_timeout: 5000 },
  });
  await migrate(drizzle(client), { migrationsFolder: 'drizzle' });
  const adopted = await applyModuleDatabaseMigrations(client, plan);
  const objects: Array<{ type: string; name: string; sha256: string }> = [];
  const provenance = z.object({
    objects: z
      .array(
        z.object({
          type: z.enum(['function', 'trigger', 'check', 'index']),
          name: z.string().min(1).max(2000),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
        })
      )
      .min(1)
      .max(4096),
  });
  for (const entry of plan.modules)
    if (entry.migrations.length)
      objects.push(
        ...provenance.parse(
          await Bun.file('src/' + entry.id + '/database/provenance.json').json()
        ).objects
      );
  await verifyDatabaseInvariants(client, objects);
  const [original] = await client<
    { definition: string }[]
  >`SELECT pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='indigo_assert_user_writable' LIMIT 1`;
  if (!original?.definition.includes('BEGIN'))
    throw new Error('Expected foundation function missing');
  const conflicting = original.definition.replace(
    'BEGIN',
    'BEGIN\n-- Disposable definition conflict probe.\n'
  );
  await client.unsafe(conflicting);
  await client`DELETE FROM drizzle.indigo_module_migrations`;
  let conflictRefused = false;
  try {
    await applyModuleDatabaseMigrations(client, plan);
  } catch (error) {
    conflictRefused = String(error).includes('requires explicit upgrade');
  }
  if (!conflictRefused)
    throw new Error('Conflicting foundation definition was accepted');
  const [retained] = await client<
    { definition: string }[]
  >`SELECT pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='indigo_assert_user_writable' LIMIT 1`;
  if (retained?.definition !== conflicting)
    throw new Error('Existing conflicting function was overwritten');
  await client.unsafe(original.definition);
  await applyModuleDatabaseMigrations(client, plan);
  for (const object of objects)
    if (object.type === 'function') {
      const opening = object.name.indexOf('(');
      if (opening <= 0 || !object.name.endsWith(')'))
        throw new Error('Invalid owned function identity');
      const [fn] = await client<
        { signature: string }[]
      >`SELECT p.oid::regprocedure::text AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname=${object.name.slice(0, opening)} AND pg_get_function_identity_arguments(p.oid)=${object.name.slice(opening + 1, -1)} LIMIT 2`;
      if (
        !fn ||
        !/^(?:public\.)?[a-z_]+\((?:[a-z_]+(?:, ?)?)*\)$/.test(fn.signature)
      )
        throw new Error('Unexpected owned function signature');
      await client.unsafe('DROP FUNCTION ' + fn.signature + ' CASCADE');
    }
  await client`DELETE FROM drizzle.indigo_module_migrations`;
  const installed = await applyModuleDatabaseMigrations(client, plan);
  await verifyDatabaseInvariants(client, objects);
  const [trigger] = await client<
    { table_name: string; name: string; enabled: string }[]
  >`SELECT c.relname AS table_name,t.tgname AS name,t.tgenabled AS enabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal ORDER BY c.relname,t.tgname LIMIT 1`;
  if (
    !trigger ||
    !/^[a-z_]+$/.test(trigger.table_name) ||
    !/^[a-z_]+$/.test(trigger.name) ||
    !['O', 'A'].includes(trigger.enabled)
  )
    throw new Error('Unexpected probe trigger');
  await client`DELETE FROM drizzle.indigo_module_migrations`;
  await client.unsafe(
    'ALTER TABLE public."' +
      trigger.table_name +
      '" DISABLE TRIGGER "' +
      trigger.name +
      '"'
  );
  let refused = false;
  try {
    await applyModuleDatabaseMigrations(client, plan);
  } catch (error) {
    refused = String(error).includes('disabled or changed');
  }
  if (!refused) throw new Error('Disabled invariant was accepted');
  const [count] = await client<
    { count: number }[]
  >`SELECT count(*)::int AS count FROM drizzle.indigo_module_migrations`;
  if (count?.count !== 0)
    throw new Error('Failed application left migration receipts');
  await client.unsafe(
    'ALTER TABLE public."' +
      trigger.table_name +
      '" ENABLE ' +
      (trigger.enabled === 'A' ? 'ALWAYS ' : '') +
      'TRIGGER "' +
      trigger.name +
      '"'
  );
  const restored = await applyModuleDatabaseMigrations(client, plan);
  await verifyDatabaseInvariants(client, objects);
  console.log(
    JSON.stringify({
      adopted,
      installed,
      restored,
      objectsVerified: objects.length,
      disabledTriggerRefused: true,
      conflictingDefinitionRefused: true,
      failedReceipts: count.count,
    })
  );
} finally {
  if (client) await client.end({ timeout: 5 });
  try {
    if (created)
      await admin.unsafe('DROP DATABASE IF EXISTS "' + name + '" WITH (FORCE)');
  } finally {
    await admin.end({ timeout: 5 });
  }
}
