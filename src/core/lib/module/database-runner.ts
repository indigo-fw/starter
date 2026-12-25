import type { createPostgresClient } from '../infra/postgres';
import type { PreparedModuleDatabasePlan } from './database-plan';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

type Client = ReturnType<typeof createPostgresClient<Record<string, never>>>;
type Reader = Pick<Client, 'unsafe'>;
const receiptSchema = z
  .object({
    module_id: z
      .string()
      .max(80)
      .regex(/^core(?:-[a-z0-9]+)*$/),
    migration_id: z
      .string()
      .max(80)
      .regex(/^[0-9]{4}_[a-z][a-z0-9_]*$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
type Receipt = z.infer<typeof receiptSchema>;
function invalid(message: string): never {
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
}
async function receipts(client: Reader): Promise<Receipt[]> {
  const [table] = await client.unsafe<{ present: boolean }[]>(
    "SELECT to_regclass('drizzle.indigo_module_migrations') IS NOT NULL AS present"
  );
  if (!table?.present) return [];
  const rows: unknown = await client.unsafe(
    'SELECT module_id, migration_id, sha256 FROM drizzle.indigo_module_migrations ORDER BY module_id, migration_id LIMIT 10001'
  );
  const parsed = z.array(receiptSchema).max(10000).safeParse(rows);
  if (!parsed.success)
    invalid('Invalid or excessive module migration receipts');
  return parsed.data;
}
/** Selected histories must be exact manifest prefixes; omitted modules remain untouched. */
export function assertModuleDatabaseHistory(
  plan: PreparedModuleDatabasePlan,
  rows: readonly Receipt[]
): void {
  for (const entry of plan.modules) {
    const history = rows
      .filter((row) => row.module_id === entry.id)
      .sort((a, b) =>
        a.migration_id < b.migration_id
          ? -1
          : a.migration_id > b.migration_id
            ? 1
            : 0
      );
    if (history.length > entry.migrations.length)
      invalid('Module migration history was removed: ' + entry.id);
    for (let index = 0; index < history.length; index++) {
      const applied = history[index],
        expected = entry.migrations[index];
      if (!applied || !expected || applied.migration_id !== expected.id)
        invalid(
          'Module migration history is not an ordered prefix: ' + entry.id
        );
      if (applied.sha256 !== expected.sha256)
        invalid(
          'Applied module migration checksum changed: ' +
            entry.id +
            '/' +
            applied.migration_id
        );
    }
  }
}
/** Read-only preflight for the standard runner before applying ORM schema changes. */
export async function verifyModuleDatabaseHistory(
  client: Reader,
  plan: PreparedModuleDatabasePlan
): Promise<void> {
  assertModuleDatabaseHistory(plan, await receipts(client));
}
/** Startup is read-only and refuses pending module invariants before providers or workers initialize. */
export async function assertModuleDatabaseReady(
  client: Reader,
  plan: PreparedModuleDatabasePlan
): Promise<void> {
  const history = await receipts(client);
  assertModuleDatabaseHistory(plan, history);
  const applied = new Set(
    history.map((row) => row.module_id + ':' + row.migration_id)
  );
  for (const migration of plan.migrations)
    if (!applied.has(migration.moduleId + ':' + migration.id))
      invalid(
        'Module database migrations are pending: ' +
          migration.moduleId +
          '/' +
          migration.id +
          '. Run bun run db:migrate before startup.'
      );
}
export interface ModuleDatabaseMigrationResult {
  readonly applied: number;
  readonly skipped: number;
}
/** SQL and its UUID receipts commit together. The caller supplies the already verified, captured plan. */
export async function applyModuleDatabaseMigrations(
  client: Client,
  plan: PreparedModuleDatabasePlan
): Promise<ModuleDatabaseMigrationResult> {
  if (!plan.migrations.length) {
    if (plan.modules.length) await verifyModuleDatabaseHistory(client, plan);
    return Object.freeze({ applied: 0, skipped: 0 });
  }
  return client.begin(async (transaction) => {
    await transaction.unsafe(
      "SELECT pg_advisory_xact_lock(hashtext('indigo-module-database')::bigint)"
    );
    await transaction.unsafe('CREATE SCHEMA IF NOT EXISTS drizzle');
    await transaction.unsafe(`CREATE TABLE IF NOT EXISTS drizzle.indigo_module_migrations (
      id uuid PRIMARY KEY,
      module_id varchar(80) NOT NULL,
      migration_id varchar(80) NOT NULL,
      sha256 varchar(64) NOT NULL,
      applied_at timestamp with time zone NOT NULL DEFAULT now(),
      UNIQUE (module_id, migration_id)
    )`);
    const history = await receipts(transaction);
    assertModuleDatabaseHistory(plan, history);
    const complete = new Set(
      history.map((row) => row.module_id + ':' + row.migration_id)
    );
    let applied = 0,
      skipped = 0;
    for (const migration of plan.migrations) {
      if (complete.has(migration.moduleId + ':' + migration.id)) {
        skipped++;
        continue;
      }
      for (const statement of migration.statements)
        await transaction.unsafe(statement);
      await transaction.unsafe(
        'INSERT INTO drizzle.indigo_module_migrations (id, module_id, migration_id, sha256) VALUES ($1, $2, $3, $4)',
        [
          crypto.randomUUID(),
          migration.moduleId,
          migration.id,
          migration.sha256,
        ]
      );
      applied++;
    }
    return Object.freeze({ applied, skipped });
  });
}
