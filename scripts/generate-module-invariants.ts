/** Prepare immutable owned SQL from the disposable schema inventory. Does not execute SQL or publish modules. */
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';

const identifier = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => !value.includes('\0'));
const owner = z
  .string()
  .max(80)
  .regex(/^core(?:-[a-z0-9]+)*$/)
  .nullable();
const object = z.object({
  name: identifier,
  table_name: identifier,
  owner,
  definition: z
    .string()
    .min(1)
    .max(2 * 1024 * 1024),
});
const inventorySchema = z.object({
  version: z.literal(1),
  source: z.literal('fresh-local-drizzle-schema-only'),
  migrationHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(1024),
  functions: z
    .array(
      z.object({
        oid: z.string().regex(/^[0-9]+$/),
        name: identifier,
        arguments: z.string().max(2000),
        definition: z
          .string()
          .min(1)
          .max(2 * 1024 * 1024),
      })
    )
    .max(1024),
  triggers: z
    .array(
      object.extend({
        function_id: z.string().regex(/^[0-9]+$/),
        enabled: z.enum(['O', 'A']),
      })
    )
    .max(4096),
  constraints: z.array(object.extend({ type: z.string().max(1) })).max(10000),
  indexes: z.array(object).max(10000),
});
const input = process.argv[2];
const destination = process.argv[4];
if (
  !input ||
  !(
    process.argv.length === 3 ||
    (process.argv.length === 5 && process.argv[3] === '--target' && destination)
  )
)
  throw new Error('Provide one inventory, optionally --target <new-directory>');
const outputRoot = destination ? resolve(destination) : process.cwd();
if (
  destination &&
  (existsSync(outputRoot) ||
    !lstatSync(dirname(outputRoot)).isDirectory() ||
    lstatSync(dirname(outputRoot)).isSymbolicLink())
)
  throw new Error(
    'Candidate target must be a new directory with an existing regular parent'
  );
const path = realpathSync(input),
  info = lstatSync(input);
if (
  !info.isFile() ||
  info.isSymbolicLink() ||
  info.size > 8 * 1024 * 1024 ||
  dirname(path) !== realpathSync(tmpdir()) ||
  !/^indigo-module-invariants-[a-f0-9-]{36}\.json$/.test(basename(path))
)
  throw new Error('Expected the bounded local disposable-schema inventory');
const inventory = inventorySchema.parse(
  JSON.parse(readFileSync(path, 'utf8')) as unknown
);
const currentHashes = readMigrationFiles({ migrationsFolder: 'drizzle' }).map(
  (item) => item.hash
);
const hashes = currentHashes.slice(0, inventory.migrationHashes.length);
if (
  !hashes.length ||
  JSON.stringify(hashes) !== JSON.stringify(inventory.migrationHashes)
)
  throw new Error('Global migration source prefix changed since inventory');
const supported = [
  'core',
  'core-chat',
  'core-chat-scenes',
  'core-chat-progression',
  'core-chat-gifts',
  'core-reward-calendar',
];
const helperOwners = new Map([
  ['indigo_assert_user_writable', 'core'],
  ['indigo_install_user_write_fence', 'core'],
]);
const functionOwners = new Map<string, string>();
for (const fn of inventory.functions) {
  const references = inventory.triggers.filter(
    (trigger) => trigger.function_id === fn.oid
  );
  if (references.some((trigger) => trigger.owner === null))
    throw new Error('Unowned function reference: ' + fn.name);
  const owners = [
    ...new Set(
      references.flatMap((trigger) => (trigger.owner ? [trigger.owner] : []))
    ),
  ];
  const selected =
    owners.length === 1
      ? owners[0]
      : owners.includes('core')
        ? 'core'
        : helperOwners.get(fn.name);
  if (!selected || !supported.includes(selected))
    throw new Error('Function ownership requires review: ' + fn.name);
  functionOwners.set(fn.oid, selected);
}
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const quoted = (value: string) => '"' + value.replaceAll('"', '""') + '"';
function dollar(value: string, label: string): string {
  // SQL source must remain LF-stable while preserving historical function-body CR bytes exactly.
  if (value.includes('\r'))
    return (
      "E'" +
      value
        .replaceAll('\\', '\\\\')
        .replaceAll("'", "''")
        .replaceAll('\r', '\\r') +
      "'"
    );
  let token = '$indigo_' + label + '_' + digest(value).slice(0, 16) + '$';
  while (value.includes(token)) token = token.slice(0, -1) + '_x$';
  return token + value + token;
}
function adopt(
  query: string,
  definition: string,
  install: string,
  identity: string,
  enabledQuery?: string,
  enabled?: string
): string {
  const body = `DECLARE current_definition text; current_enabled text;
BEGIN
  ${query} INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE ${dollar(install, 'ddl')};
    ${query} INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM ${dollar(definition, 'expected')} THEN
    RAISE EXCEPTION ${literal('Module invariant requires explicit upgrade: ' + identity)};
  END IF;
  ${enabledQuery ? `${enabledQuery} INTO current_enabled; IF current_enabled IS DISTINCT FROM ${literal(enabled ?? 'O')} THEN RAISE EXCEPTION ${literal('Module invariant is disabled or changed: ' + identity)}; END IF;` : ''}
END;`;
  return 'DO ' + dollar(body, 'bootstrap') + ';';
}
const writes: Array<{ path: string; content: string }> = [],
  reports: Array<{
    id: string;
    functions: number;
    triggers: number;
    checks: number;
    indexes: number;
    bytes: number;
  }> = [];
for (const id of supported) {
  const statements: string[] = [],
    evidence: Array<{ type: string; name: string; sha256: string }> = [];
  const functions = inventory.functions.filter(
    (fn) => functionOwners.get(fn.oid) === id
  );
  for (const fn of functions) {
    const query = `SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname=${literal(fn.name)} AND pg_get_function_identity_arguments(p.oid)=${literal(fn.arguments)}`;
    statements.push(adopt(query, fn.definition, fn.definition, fn.name));
    evidence.push({
      type: 'function',
      name: fn.name + '(' + fn.arguments + ')',
      sha256: digest(fn.definition),
    });
  }
  const triggers = inventory.triggers.filter((item) => item.owner === id);
  for (const trigger of triggers) {
    const condition = `FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=${literal(trigger.table_name)} AND t.tgname=${literal(trigger.name)} AND NOT t.tgisinternal`;
    const install =
      trigger.definition +
      (trigger.enabled === 'A'
        ? '; ALTER TABLE public.' +
          quoted(trigger.table_name) +
          ' ENABLE ALWAYS TRIGGER ' +
          quoted(trigger.name)
        : '');
    statements.push(
      adopt(
        'SELECT pg_get_triggerdef(t.oid,false) ' + condition,
        trigger.definition,
        install,
        trigger.table_name + '.' + trigger.name,
        'SELECT t.tgenabled::text ' + condition,
        trigger.enabled
      )
    );
    evidence.push({
      type: 'trigger',
      name: trigger.table_name + '.' + trigger.name,
      sha256: digest(trigger.definition + ':' + trigger.enabled),
    });
  }
  const checks = inventory.constraints.filter(
    (item) => item.owner === id && item.type === 'c'
  );
  for (const check of checks) {
    const query = `SELECT pg_get_constraintdef(con.oid,false) FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=${literal(check.table_name)} AND con.conname=${literal(check.name)}`;
    statements.push(
      adopt(
        query,
        check.definition,
        'ALTER TABLE public.' +
          quoted(check.table_name) +
          ' ADD CONSTRAINT ' +
          quoted(check.name) +
          ' ' +
          check.definition,
        check.table_name + '.' + check.name
      )
    );
    evidence.push({
      type: 'check',
      name: check.table_name + '.' + check.name,
      sha256: digest(check.definition),
    });
  }
  const indexes = inventory.indexes.filter((item) => item.owner === id);
  for (const index of indexes) {
    const query = `SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=${literal(index.name)} AND c.relkind='i'`;
    statements.push(
      adopt(query, index.definition, index.definition, index.name)
    );
    evidence.push({
      type: 'index',
      name: index.table_name + '.' + index.name,
      sha256: digest(index.definition),
    });
  }
  const sql =
    '-- Immutable module-owned database invariants. Existing matching objects are adopted; conflicting objects require an explicit upgrade.\n' +
    statements.join('\n\n--> statement-breakpoint\n') +
    '\n';
  const base = resolve(outputRoot, 'src', id, 'database');
  const manifest =
    "import type { ModuleDatabaseMigration } from '@/core/lib/module/module-config';\n\nexport const MODULE_DATABASE_MIGRATIONS = [\n  {\n    id: '0001_invariants',\n    sha256: '" +
    digest(sql) +
    "',\n    bytes: " +
    Buffer.byteLength(sql) +
    ',\n  },\n] as const satisfies readonly ModuleDatabaseMigration[];\n';
  writes.push(
    { path: join(base, '0001_invariants.sql'), content: sql },
    { path: join(base, 'manifest.ts'), content: manifest },
    {
      path: join(base, 'provenance.json'),
      content:
        JSON.stringify(
          {
            version: 1,
            source: inventory.source,
            sourceMigrationHashes: hashes,
            sqlSha256: digest(sql),
            objects: evidence,
          },
          null,
          2
        ) + '\n',
    }
  );
  reports.push({
    id,
    functions: functions.length,
    triggers: triggers.length,
    checks: checks.length,
    indexes: indexes.length,
    bytes: Buffer.byteLength(sql),
  });
}
if (writes.some((write) => write.content.includes('\r')))
  throw new Error('Generated owned artifacts must be LF-stable');
for (const write of writes)
  if (
    existsSync(write.path) &&
    readFileSync(write.path, 'utf8') !== write.content
  )
    throw new Error(
      'Refusing to rewrite an immutable module baseline: ' + write.path
    );
if (destination) mkdirSync(outputRoot);
for (const write of writes) {
  mkdirSync(dirname(write.path), { recursive: true });
  if (!existsSync(write.path))
    writeFileSync(write.path, write.content, { flag: 'wx' });
}
console.log(
  JSON.stringify({
    moduleBaselines: reports,
    files: writes.length,
    sqlExecuted: false,
  })
);
