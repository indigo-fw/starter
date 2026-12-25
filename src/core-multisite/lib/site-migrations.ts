/**
 * Run-time runner for per-site migrations generated into drizzle-sites/
 * (site-migrations-generate.ts). Everything for one schema happens in one
 * transaction on one connection:
 *
 * 1. a per-schema advisory lock serialises concurrent runners;
 * 2. the schema and its journal table are created if missing;
 * 3. applied entries must match this build by tag and hash (fail closed on
 *    edited, missing or out-of-order history);
 * 4. pending statements run with the placeholder replaced by the schema and
 *    are refused if they could change public (siteStatement);
 * 5. triggers of the public copies (for example search vectors) are mirrored
 *    onto the site tables, still calling the shared public functions.
 *
 * No search_path is set for the DDL: every generated statement is fully
 * qualified, so the shared pool is never touched.
 */
import type { SiteJournal } from './site-migrations-generate';
import {
  SITE_MIGRATIONS_TABLE,
  SITE_SCHEMA_PLACEHOLDER,
  siteStatement,
} from './site-tables';
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { type DbClient, db } from '@/server/db';

export interface SiteMigration {
  tag: string;
  hash: string;
  statements: string[];
}
export interface SiteMigrationSet {
  migrations: SiteMigration[];
  /** Per-site tables of the latest migration (trigger mirroring). */
  tables: string[];
}

const SITE_SCHEMA = /^site_[a-z0-9_]+$/;

/** Read generated per-site migrations; defaults to <cwd>/drizzle-sites. */
export function readSiteMigrations(
  dir = path.join(process.cwd(), 'drizzle-sites')
): SiteMigrationSet {
  const journalFile = path.join(dir, 'meta', '_journal.json');
  if (!existsSync(journalFile))
    throw new Error(
      `No per-site migrations in ${dir}; run bun run db:generate:sites`
    );
  const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as SiteJournal;
  if (journal.placeholder !== SITE_SCHEMA_PLACEHOLDER)
    throw new Error(`Unexpected site placeholder ${journal.placeholder}`);
  const migrations = journal.entries.map((entry) => {
    const text = readFileSync(path.join(dir, `${entry.tag}.sql`), 'utf8');
    return {
      tag: entry.tag,
      hash: createHash('sha256').update(text).digest('hex'),
      statements: text
        .split('--> statement-breakpoint')
        .map((s) => s.trim())
        .filter(Boolean),
    };
  });
  return { migrations, tables: journal.entries.at(-1)?.tables ?? [] };
}

/** Apply pending per-site migrations to one site schema (creating it if needed). */
export async function runSiteMigrations(
  schemaName: string,
  options: { set?: SiteMigrationSet; executor?: DbClient } = {}
): Promise<{ applied: string[] }> {
  if (!SITE_SCHEMA.test(schemaName))
    throw new Error(`Invalid schema name: ${schemaName}`);
  const set = options.set ?? readSiteMigrations();
  const schema = `"${schemaName}"`;
  const journal = `${schema}."${SITE_MIGRATIONS_TABLE}"`;
  return (options.executor ?? db).transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('indigo.site_migrations'), hashtext(${schemaName}))`
    );
    await tx.execute(sql.raw(`CREATE SCHEMA IF NOT EXISTS ${schema}`));
    await tx.execute(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS ${journal} (tag text PRIMARY KEY, hash text NOT NULL, applied_at timestamp with time zone NOT NULL DEFAULT now())`
      )
    );
    const rows = await tx.execute<{ tag: string; hash: string }>(
      sql.raw(`SELECT tag, hash FROM ${journal} ORDER BY tag`)
    );
    const applied = new Map(rows.map((r) => [r.tag, r.hash]));
    for (const [tag, hash] of applied) {
      const known = set.migrations.find((m) => m.tag === tag);
      if (!known)
        throw new Error(
          `${schemaName} has per-site migration ${tag}, which this build does not know`
        );
      if (known.hash !== hash)
        throw new Error(
          `${schemaName} applied a different version of per-site migration ${tag}`
        );
    }
    const firstPending = set.migrations.findIndex((m) => !applied.has(m.tag));
    if (
      firstPending >= 0 &&
      set.migrations.slice(firstPending).some((m) => applied.has(m.tag))
    )
      throw new Error(`${schemaName} per-site history is out of order`);

    const done: string[] = [];
    for (const migration of firstPending < 0
      ? []
      : set.migrations.slice(firstPending)) {
      for (const statement of migration.statements)
        await tx.execute(sql.raw(siteStatement(statement, schemaName)));
      await tx.execute(
        sql`INSERT INTO ${sql.raw(journal)} (tag, hash) VALUES (${migration.tag}, ${migration.hash})`
      );
      done.push(migration.tag);
    }
    await mirrorTriggers(tx, schemaName, set.tables);
    return { applied: done };
  });
}

/**
 * Create missing triggers and replace changed ones on the site copies, from
 * the public copies' definitions. Triggers only present on the site are left
 * alone. Printed with an empty search_path so names come out qualified.
 */
async function mirrorTriggers(
  tx: Parameters<Parameters<DbClient['transaction']>[0]>[0],
  schemaName: string,
  tables: string[]
): Promise<void> {
  if (!tables.length) return;
  if (tables.some((t) => !/^[a-z][a-z0-9_]*$/.test(t)))
    throw new Error('Invalid per-site table name in journal');
  const inList = sql.raw(`(${tables.map((t) => `'${t}'`).join(',')})`);
  const [state] = await tx.execute<{ previous: string }>(
    sql`SELECT current_setting('search_path') AS previous`
  );
  await tx.execute(sql`SELECT set_config('search_path', '', true)`);
  const list = (namespace: string) =>
    tx.execute<{ table_name: string; name: string; def: string }>(
      sql`SELECT c.relname AS table_name, t.tgname AS name, pg_get_triggerdef(t.oid) AS def
          FROM pg_trigger t
          JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ${namespace} AND NOT t.tgisinternal
            AND c.relname IN ${inList}`
    );
  const existing = new Map(
    (await list(schemaName)).map((t) => [`${t.table_name}.${t.name}`, t.def])
  );
  for (const trigger of await list('public')) {
    const from = ` ON public.${trigger.table_name} `;
    if (!trigger.def.includes(from)) continue;
    const def = trigger.def.replace(
      from,
      ` ON ${schemaName}.${trigger.table_name} `
    );
    const current = existing.get(`${trigger.table_name}.${trigger.name}`);
    if (current === def) continue;
    if (current)
      await tx.execute(
        sql.raw(
          `DROP TRIGGER "${trigger.name}" ON "${schemaName}"."${trigger.table_name}"`
        )
      );
    await tx.execute(sql.raw(def));
  }
  await tx.execute(
    sql`SELECT set_config('search_path', ${state!.previous}, true)`
  );
}
