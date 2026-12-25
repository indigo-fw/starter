/**
 * Which tables live in each site schema, and how the shared drizzle-kit
 * snapshot is turned into a per-site one. Pure functions: used by the
 * generator (dev time) and by the runner's safety checks (run time).
 *
 * Per-site tables are re-homed into a reserved placeholder schema so
 * drizzle-kit emits fully qualified DDL ("indigo_site"."cms_posts"); the
 * runner substitutes the real site schema. Foreign keys into the set stay
 * inside the site, foreign keys to anything else point at public.
 */

/** Reserved schema name used in generated per-site SQL. Never a real schema. */
export const SITE_SCHEMA_PLACEHOLDER = 'indigo_site';

/** Per-site journal table, created inside each site schema. */
export const SITE_MIGRATIONS_TABLE = '__indigo_site_migrations';

/**
 * Default per-site set: editorial CMS content and the polymorphic tables that
 * point at it. Personal data (comments, reactions, forms, store orders, carts,
 * fenced account tables) stays shared, because account erasure and export
 * hooks only cover public. User links here are editorial (ON DELETE SET NULL).
 */
export const DEFAULT_SITE_TABLES = [
  'cms_posts',
  'cms_post_attachments',
  'cms_categories',
  'cms_terms',
  'cms_term_relationships',
  'cms_portfolio',
  'cms_showcase',
  'cms_options',
  'cms_menus',
  'cms_menu_items',
  'cms_slug_redirects',
  'cms_translations',
  'cms_custom_field_definitions',
  'cms_custom_field_values',
  'cms_docs',
  'cms_media',
  'cms_content_revisions',
  'cms_authors',
  'cms_author_relationships',
] as const;

interface SnapshotColumn {
  name: string;
  default?: unknown;
  [key: string]: unknown;
}
interface SnapshotForeignKey {
  tableFrom: string;
  tableTo: string;
  schemaTo?: string;
  [key: string]: unknown;
}
export interface SnapshotTable {
  name: string;
  schema: string;
  columns: Record<string, SnapshotColumn>;
  foreignKeys: Record<string, SnapshotForeignKey>;
  [key: string]: unknown;
}
export interface Snapshot {
  id: string;
  prevId: string;
  tables: Record<string, SnapshotTable>;
  _meta?: {
    columns?: Record<string, string>;
    tables?: Record<string, string>;
    schemas?: Record<string, string>;
  };
  [key: string]: unknown;
}

export interface SiteTablePlan {
  /** Requested tables present in the shared snapshot, sorted. */
  tables: string[];
  /** Requested tables absent from the snapshot (module not installed). */
  skipped: string[];
}

export class SiteTableError extends Error {
  constructor(readonly problems: string[]) {
    super('Invalid per-site table set:\n- ' + problems.join('\n- '));
    this.name = 'SiteTableError';
  }
}

const NAME = /^[a-z][a-z0-9_]*$/;

/** Tables that received an account write fence anywhere in the shared SQL. */
export function fencedTablesFromSql(sql: string): Set<string> {
  const fenced = new Set<string>();
  const patterns = [
    /indigo_install_user_write_fence\(\s*'([a-z_][a-z0-9_]*)'/g,
    /to_regclass\('public\.([a-z_][a-z0-9_]*)'\)/g,
    /CREATE TRIGGER indigo_user_write_fence\s+BEFORE INSERT OR UPDATE ON\s+(?:public\.)?"?([a-z_][a-z0-9_]*)"?/g,
  ];
  for (const pattern of patterns)
    for (const match of sql.matchAll(pattern)) fenced.add(match[1]!);
  return fenced;
}

/**
 * Validate a requested per-site set against the shared snapshot. Throws a
 * SiteTableError listing every problem; absent tables are only reported.
 */
export function planSiteTables(
  shared: Snapshot,
  requested: readonly string[],
  fenced: ReadonlySet<string>
): SiteTablePlan {
  const byName = new Map(Object.values(shared.tables).map((t) => [t.name, t]));
  const problems: string[] = [];
  const tables: string[] = [];
  const skipped: string[] = [];
  for (const name of new Set(requested)) {
    if (!NAME.test(name)) problems.push(`invalid table name ${name}`);
    else if (byName.has(name)) tables.push(name);
    else skipped.push(name);
  }
  const set = new Set(tables);
  for (const table of Object.values(shared.tables)) {
    if (table.schema && table.schema !== 'public')
      if (table.schema === SITE_SCHEMA_PLACEHOLDER)
        problems.push(
          `shared schema uses reserved name ${SITE_SCHEMA_PLACEHOLDER}`
        );
    for (const fk of Object.values(table.foreignKeys))
      if (set.has(fk.tableTo) && !set.has(table.name))
        problems.push(
          `shared table ${table.name} references per-site ${fk.tableTo}; add ${table.name} to the set or drop the reference`
        );
  }
  for (const name of tables) {
    if (fenced.has(name))
      problems.push(
        `${name} carries an account write fence; erasure and export only cover public, so it must stay shared`
      );
    for (const column of Object.values(byName.get(name)!.columns))
      if (
        typeof column.default === 'string' &&
        /nextval\s*\(/i.test(column.default)
      )
        problems.push(
          `${name}.${column.name} draws from a sequence that would be shared across sites`
        );
  }
  if (problems.length) throw new SiteTableError(problems);
  return { tables: tables.sort(), skipped: skipped.sort() };
}

/** Empty snapshot with the shared snapshot's format fields. */
export function emptySnapshot(shared: Snapshot, id: string): Snapshot {
  return {
    ...shared,
    id,
    prevId: '00000000-0000-0000-0000-000000000000',
    tables: {},
    enums: {},
    schemas: {},
    sequences: {},
    roles: {},
    policies: {},
    views: {},
    _meta: { columns: {}, schemas: {}, tables: {} },
  };
}

/**
 * Re-home the per-site tables into the placeholder schema. Enums, sequences,
 * views and policies stay shared (types resolve from public).
 */
export function buildSiteSnapshot(
  shared: Snapshot,
  tables: readonly string[],
  id: string,
  prevId: string
): Snapshot {
  const set = new Set(tables);
  const site = emptySnapshot(shared, id);
  site.prevId = prevId;
  for (const table of Object.values(shared.tables)) {
    if (!set.has(table.name)) continue;
    const copy = structuredClone(table);
    copy.schema = SITE_SCHEMA_PLACEHOLDER;
    for (const fk of Object.values(copy.foreignKeys))
      fk.schemaTo = set.has(fk.tableTo) ? SITE_SCHEMA_PLACEHOLDER : 'public';
    site.tables[`${SITE_SCHEMA_PLACEHOLDER}.${table.name}`] = copy;
  }
  return site;
}

const DDL_SHAPE =
  /^\s*(CREATE TABLE|ALTER TABLE|CREATE (UNIQUE )?INDEX|DROP INDEX|DROP TABLE|CREATE TYPE|ALTER TYPE|DROP TYPE)\b/i;

/**
 * Statements of a shared migration that touch per-site tables but are not
 * schema-shaped DDL (data changes, functions, triggers, DO blocks). Snapshots
 * cannot carry them, so each needs an explicit per-site decision.
 */
export function customSiteStatements(
  sql: string,
  tables: readonly string[]
): string[] {
  const hits: string[] = [];
  for (const raw of sql.split('--> statement-breakpoint')) {
    const statement = raw.trim();
    if (!statement || DDL_SHAPE.test(statement)) continue;
    if (
      tables.some((t) =>
        new RegExp(`(?<![a-z0-9_])"?${t}"?(?![a-z0-9_])`).test(statement)
      )
    )
      hits.push(statement);
  }
  return hits;
}

const SITE_SCHEMA = /^site_[a-z0-9_]+$/;
const PLACEHOLDER_REF = `"${SITE_SCHEMA_PLACEHOLDER}".`;

/**
 * Turn one generated statement into SQL for a real site schema. Refuses any
 * statement that could change public: every statement must target the
 * placeholder, and public may appear only as a foreign key target.
 */
export function siteStatement(statement: string, schemaName: string): string {
  if (!SITE_SCHEMA.test(schemaName))
    throw new Error(`Invalid schema name: ${schemaName}`);
  if (!statement.includes(PLACEHOLDER_REF))
    throw new Error(
      'Per-site statement does not target the site schema: ' +
        statement.slice(0, 120)
    );
  const publicRefs = statement.match(/"public"\./g)?.length ?? 0;
  const fkRefs = statement.match(/REFERENCES "public"\./g)?.length ?? 0;
  if (publicRefs !== fkRefs || /\bpublic\.(?!")/i.test(statement))
    throw new Error(
      'Per-site statement may only reference public as a foreign key target: ' +
        statement.slice(0, 120)
    );
  return statement.split(PLACEHOLDER_REF).join(`"${schemaName}".`);
}

/**
 * Order tables so every referenced table is copied before the tables that
 * reference it. Self references are ignored: PostgreSQL checks immediate
 * foreign keys at the end of each statement, so one INSERT ... SELECT may
 * hold both parent and child rows. Cycles between tables are refused.
 * Ties keep alphabetical order so the result is deterministic.
 */
export function copyOrder(
  tables: readonly string[],
  references: readonly (readonly [from: string, to: string])[]
): string[] {
  const set = new Set(tables);
  const needs = new Map(tables.map((t) => [t, new Set<string>()]));
  for (const [from, to] of references)
    if (from !== to && set.has(from) && set.has(to)) needs.get(from)!.add(to);
  const order: string[] = [];
  const pending = new Set([...tables].sort());
  while (pending.size) {
    const ready = [...pending].filter((t) =>
      [...needs.get(t)!].every((dep) => !pending.has(dep))
    );
    if (!ready.length)
      throw new Error(
        'Per-site tables reference each other in a cycle: ' +
          [...pending].join(', ')
      );
    for (const t of ready) {
      order.push(t);
      pending.delete(t);
    }
  }
  return order;
}
