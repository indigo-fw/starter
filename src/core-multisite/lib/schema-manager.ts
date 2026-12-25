/**
 * PostgreSQL schema manager for multisite.
 * Creates/drops per-site schemas and runs the per-site migration set in them.
 *
 * Site schemas hold only the per-site tables (site-tables.ts). Their DDL is
 * generated into `drizzle-sites/` by `bun run db:generate:sites` and applied
 * by site-migrations.ts; the shared `drizzle/` history stays in public.
 */
import {
  type SiteMigrationSet,
  readSiteMigrations,
  runSiteMigrations,
} from './site-migrations';
import { SITE_MIGRATIONS_TABLE, copyOrder } from './site-tables';
import { sql } from 'drizzle-orm';

import { createLogger } from '@/core/lib/infra/logger';
import { type DbClient, type DrizzleDBOrTx, db } from '@/server/db';

const log = createLogger('multisite-schema');

/**
 * Create a site schema with every per-site table. Atomic: on failure nothing
 * is left behind, not even the schema.
 */
export async function createSiteSchema(
  schemaName: string,
  options: { set?: SiteMigrationSet } = {}
): Promise<void> {
  validateSchemaName(schemaName);

  log.info(`Creating schema: ${schemaName}`);
  const { applied } = await runSiteMigrations(schemaName, options);
  log.info(`Schema created and migrated: ${schemaName}`, {
    migrations: applied.length,
  });
}

/**
 * Create `targetSchema` and copy every per-site table of `sourceSchema` into
 * it, all in one REPEATABLE READ transaction: one consistent snapshot of the
 * source, and on any error nothing remains, not even the target schema.
 *
 * Fails instead of skipping: the target must not exist yet, the source must
 * be on exactly the same per-site migration history (run db:migrate:sites
 * first), the source may hold no tables outside the per-site set, and every
 * copied table must end with the source's row count. Tables are copied
 * parents first along their foreign keys, with explicit column lists.
 */
export async function cloneSiteSchema(
  sourceSchema: string,
  targetSchema: string,
  options: { set?: SiteMigrationSet; executor?: DbClient } = {}
): Promise<{ tables: { table: string; rows: number }[] }> {
  validateSchemaName(sourceSchema);
  validateSchemaName(targetSchema);
  if (sourceSchema === targetSchema)
    throw new Error('Cannot clone a site schema into itself');
  const set = options.set ?? readSiteMigrations();
  const executor = options.executor ?? db;

  return executor.transaction(
    async (tx) => {
      // Same lock as the migration runner, so a concurrent migration or clone
      // of the target waits for this transaction.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('indigo.site_migrations'), hashtext(${targetSchema}))`
      );
      const [state] = await tx.execute<{
        source: boolean;
        target: boolean;
      }>(
        sql`SELECT to_regnamespace(${sourceSchema}) IS NOT NULL AS source, to_regnamespace(${targetSchema}) IS NOT NULL AS target`
      );
      if (!state?.source)
        throw new Error(`Source site schema not found: ${sourceSchema}`);
      if (state.target)
        throw new Error(`Target site schema already exists: ${targetSchema}`);

      const journal = await tx.execute<{ tag: string; hash: string }>(
        sql.raw(
          `SELECT tag, hash FROM "${sourceSchema}"."${SITE_MIGRATIONS_TABLE}" ORDER BY tag`
        )
      );
      const expected = set.migrations.map((m) => `${m.tag}:${m.hash}`);
      if (
        journal.map((r) => `${r.tag}:${r.hash}`).join('|') !==
        [...expected].sort().join('|')
      )
        throw new Error(
          `${sourceSchema} is not on the current per-site migrations; run db:migrate:sites before cloning`
        );

      const present = await tx.execute<{ table_name: string }>(
        sql`SELECT c.relname AS table_name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = ${sourceSchema} AND c.relkind IN ('r', 'p') AND c.relname <> ${SITE_MIGRATIONS_TABLE}`
      );
      const unknown = present
        .map((r) => r.table_name)
        .filter((t) => !set.tables.includes(t));
      if (unknown.length)
        throw new Error(
          `${sourceSchema} has tables outside the per-site set, refusing to clone: ${unknown.sort().join(', ')}`
        );

      await runSiteMigrations(targetSchema, { set, executor: tx });

      const references = await tx.execute<{ from: string; to: string }>(
        sql`SELECT c.relname AS "from", tc.relname AS "to"
            FROM pg_constraint k
            JOIN pg_class c ON c.oid = k.conrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            JOIN pg_class tc ON tc.oid = k.confrelid
            JOIN pg_namespace tn ON tn.oid = tc.relnamespace
            WHERE k.contype = 'f' AND n.nspname = ${targetSchema} AND tn.nspname = ${targetSchema}`
      );
      const copied: { table: string; rows: number }[] = [];
      for (const table of copyOrder(
        set.tables,
        references.map((r) => [r.from, r.to] as const)
      )) {
        const columns = await tx.execute<{ name: string }>(
          sql`SELECT a.attname AS name FROM pg_attribute a
              JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = ${targetSchema} AND c.relname = ${table}
                AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
              ORDER BY a.attnum`
        );
        const list = columns.map((c) => `"${c.name}"`).join(', ');
        const inserted = await tx.execute(
          sql.raw(
            `INSERT INTO "${targetSchema}"."${table}" (${list}) OVERRIDING SYSTEM VALUE SELECT ${list} FROM "${sourceSchema}"."${table}"`
          )
        );
        const [source] = await tx.execute<{ n: number }>(
          sql.raw(`SELECT count(*)::int AS n FROM "${sourceSchema}"."${table}"`)
        );
        const rows = (inserted as unknown as { count: number }).count;
        if (rows !== source!.n)
          throw new Error(
            `Clone copied ${rows} of ${source!.n} rows of ${table}; nothing was kept`
          );
        copied.push({ table, rows });
      }
      return { tables: copied };
    },
    { isolationLevel: 'repeatable read' }
  );
}

/** Drop a site's schema (irreversible) */
export async function dropSiteSchema(schemaName: string): Promise<void> {
  validateSchemaName(schemaName);

  log.warn(`Dropping schema: ${schemaName}`);
  await db.execute(sql.raw(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`));
  log.info(`Schema dropped: ${schemaName}`);
}

/**
 * Run `fn` with unqualified table names resolving to a site schema first,
 * then public (shared tables such as user and session).
 *
 * The search_path is set with set_config(..., true), so it lives only inside
 * this transaction on the one connection that runs it: it cannot reach other
 * requests sharing the pool, and commit, rollback or a thrown error end it.
 * Only queries through the `tx` passed to `fn` are scoped; the global `db`
 * keeps resolving to public. Nested inside an outer transaction the previous
 * search_path is restored when `fn` returns (a failing `fn` rolls back its
 * savepoint, which undoes the setting too).
 *
 * Fails closed: an invalid name throws before any query, and a missing schema
 * throws instead of silently falling through to public tables.
 *
 * Replaces setSiteSearchPath/resetSearchPath, which ran a session-level SET on
 * whichever pooled connection answered and so leaked into unrelated requests.
 */
export async function withSiteSchema<T>(
  schemaName: string,
  fn: (tx: DrizzleDBOrTx) => Promise<T>,
  executor: DbClient = db
): Promise<T> {
  validateSchemaName(schemaName);
  return executor.transaction(async (tx) => {
    const [state] = await tx.execute<{ previous: string; present: boolean }>(
      sql`SELECT current_setting('search_path') AS previous, to_regnamespace(${schemaName}) IS NOT NULL AS present`
    );
    if (!state?.present)
      throw new Error(`Site schema not found: ${schemaName}`);
    await tx.execute(
      sql`SELECT set_config('search_path', quote_ident(${schemaName}) || ', public', true)`
    );
    const result = await fn(tx);
    await tx.execute(
      sql`SELECT set_config('search_path', ${state.previous}, true)`
    );
    return result;
  });
}

/** Run per-site migrations for ALL site schemas (used by `bun run db:migrate:sites`) */
export async function migrateAllSiteSchemas(
  options: { set?: SiteMigrationSet } = {}
): Promise<{ succeeded: number; failed: number }> {
  const { sites } = await import('@/core-multisite/schema/sites');

  const allSites = await db
    .select({ schemaName: sites.schemaName })
    .from(sites)
    .limit(10000);

  log.info(`Migrating ${allSites.length} site schemas...`);

  let succeeded = 0;
  let failed = 0;

  for (const site of allSites) {
    try {
      await runSiteMigrations(site.schemaName, options);
      succeeded++;
    } catch (err) {
      failed++;
      log.error(`Migration failed for ${site.schemaName}`, {
        error: String(err),
      });
    }
  }

  log.info(
    `Site migrations complete: ${succeeded} succeeded, ${failed} failed`
  );
  return { succeeded, failed };
}

/** Generate schema name from slug. Max 110 chars (column width). */
export function schemaNameFromSlug(slug: string): string {
  const name = `site_${slug.replace(/-/g, '_')}`;
  if (name.length > 110) {
    throw new Error(
      `Schema name too long (${name.length} chars, max 110). Use a shorter slug.`
    );
  }
  return name;
}

/** Validate schema name to prevent SQL injection */
function validateSchemaName(name: string): void {
  if (!/^site_[a-z0-9_]+$/.test(name)) {
    throw new Error(`Invalid schema name: ${name}`);
  }
}
