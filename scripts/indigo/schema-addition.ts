import { splitModuleMigrationSql } from '../../src/core/lib/module/database-sql';
import { generateMigration } from 'drizzle-kit/api';
import { createHash } from 'node:crypto';
import { z } from 'zod';

const snapshotSchema = z
  .object({
    version: z.literal('7'),
    dialect: z.literal('postgresql'),
    id: z.string().uuid(),
    prevId: z.string().uuid(),
    tables: z.record(
      z.string(),
      z
        .object({
          name: z
            .string()
            .min(1)
            .max(63)
            .regex(/^[a-z][a-z0-9_]*$/),
          schema: z.enum(['', 'public']),
        })
        .passthrough()
    ),
  })
  .passthrough();
const identifier = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z][a-z0-9_]*$/);

/** Stable JSON keeps a review receipt independent of serializer object order. */
export function canonicalSchemaJson(value: unknown): string {
  const encoded = JSON.stringify(value, (_key, item: unknown) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, record[key]])
      );
    }
    return item;
  });
  if (encoded === undefined) throw new Error('Schema JSON is absent');
  return encoded;
}
export function schemaFileHash(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
function fail(message: string): never {
  throw new Error(message);
}

export interface PreparedSchemaAddition {
  readonly tables: readonly string[];
  readonly statements: readonly string[];
  readonly sql: string;
  readonly snapshot: string;
  readonly digest: string;
  readonly previousId: string;
}
/** Source-only table addition. No filesystem, environment, connection or migration-history mutation. */
export async function prepareSchemaAddition(
  previousInput: unknown,
  currentInput: unknown,
  expectedTables: readonly string[]
): Promise<PreparedSchemaAddition> {
  const previous = snapshotSchema.parse(previousInput);
  const current = snapshotSchema.parse(currentInput);
  const expected = z
    .array(identifier)
    .min(1)
    .max(64)
    .parse(expectedTables)
    .sort();
  if (new Set(expected).size !== expected.length)
    fail('Duplicate expected table');
  if (current.prevId !== previous.id) fail('Schema snapshot ancestry changed');
  for (const [key, table] of Object.entries(previous.tables)) {
    if (
      key !== 'public.' + table.name ||
      !Object.hasOwn(current.tables, key) ||
      canonicalSchemaJson(current.tables[key]) !== canonicalSchemaJson(table)
    )
      fail('Existing schema table changed: ' + key);
  }
  const added = Object.entries(current.tables).filter(
    ([key]) => !Object.hasOwn(previous.tables, key)
  );
  const actual = added
    .map(([key, table]) => {
      if (key !== 'public.' + table.name) fail('Unexpected added table schema');
      return table.name;
    })
    .sort();
  if (canonicalSchemaJson(actual) !== canonicalSchemaJson(expected))
    fail('Added tables do not match the reviewed set');
  const ignored = new Set(['id', 'prevId', 'tables']);
  for (const key of new Set([
    ...Object.keys(previous),
    ...Object.keys(current),
  ])) {
    if (
      !ignored.has(key) &&
      canonicalSchemaJson(previous[key] ?? null) !==
        canonicalSchemaJson(current[key] ?? null)
    )
      fail('Non-table schema changed: ' + key);
  }
  // A content-derived UUIDv8 stabilizes the staged snapshot across repeated preparation.
  const content = { ...current, id: previous.id };
  const hash = schemaFileHash(canonicalSchemaJson(content));
  current.id =
    hash.slice(0, 8) +
    '-' +
    hash.slice(8, 12) +
    '-8' +
    hash.slice(13, 16) +
    '-a' +
    hash.slice(17, 20) +
    '-' +
    hash.slice(20, 32);
  const statements = await generateMigration(previous, current);
  if (!statements.length || statements.length > 1024)
    fail('Unexpected schema addition size');
  const created = new Set<string>();
  for (const statement of statements) {
    if (splitModuleMigrationSql(statement).length !== 1)
      fail('Unexpected compound schema statement');
    const create = /^CREATE TABLE "([a-z][a-z0-9_]*)" \(/.exec(statement);
    const alter = /^ALTER TABLE "([a-z][a-z0-9_]*)" ADD CONSTRAINT "/.exec(
      statement
    );
    const index =
      /^CREATE (?:UNIQUE )?INDEX "[a-z][a-z0-9_]*" ON "([a-z][a-z0-9_]*)" USING /.exec(
        statement
      );
    const table = create?.[1] ?? alter?.[1] ?? index?.[1];
    if (!table || !actual.includes(table))
      fail('Schema statement is outside added tables');
    if (create) {
      if (created.has(table)) fail('Duplicate table creation');
      created.add(table);
    } else if (!created.has(table))
      fail('Schema statement precedes its new table');
  }
  if (created.size !== actual.length) fail('Missing table creation');
  const sql = statements.join('\n--> statement-breakpoint\n') + '\n';
  const snapshot = canonicalSchemaJson(current) + '\n';
  return Object.freeze({
    tables: Object.freeze(actual),
    statements: Object.freeze(statements),
    sql,
    snapshot,
    previousId: previous.id,
    digest: schemaFileHash(canonicalSchemaJson({ sql, snapshot })),
  });
}
