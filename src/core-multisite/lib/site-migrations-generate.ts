/**
 * Dev-time generator for per-site migrations (bun run db:generate:sites).
 *
 * Reads the shared drizzle-kit history in drizzle/, derives the per-site
 * snapshot from the latest shared snapshot (site-tables.ts), diffs it against
 * the last per-site snapshot with drizzle-kit and writes the next migration
 * into drizzle-sites/. Never imported at run time: it needs drizzle-kit.
 *
 * Fails closed instead of guessing:
 * - custom (non-DDL) shared statements touching per-site tables need an entry
 *   in drizzle-sites/meta/acknowledged.json naming how sites are handled;
 * - renames recorded by drizzle-kit for per-site tables are refused (write the
 *   change as add, copy, drop instead);
 * - removing a table from the per-site set while public still has it is
 *   refused, because the site copies would be dropped with their data.
 */
import {
  DEFAULT_SITE_TABLES,
  SITE_SCHEMA_PLACEHOLDER,
  type Snapshot,
  type SnapshotTable,
  buildSiteSnapshot,
  customSiteStatements,
  emptySnapshot,
  fencedTablesFromSql,
  planSiteTables,
} from './site-tables';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ZERO_ID = '00000000-0000-0000-0000-000000000000';
const BREAKPOINT = '\n--> statement-breakpoint\n';

interface SharedEntry {
  idx: number;
  tag: string;
}
export interface SiteJournalEntry {
  idx: number;
  tag: string;
  /** Shared migration the per-site snapshot was derived from. */
  sharedTag: string;
  when: number;
  tables: string[];
}
export interface SiteJournal {
  version: 1;
  placeholder: string;
  entries: SiteJournalEntry[];
}

export interface GenerateSiteMigrationsOptions {
  /** Project root; defaults to the current directory. */
  root?: string;
  /** Shared migrations folder, relative to root. */
  sharedDir?: string;
  /** Per-site migrations folder, relative to root. */
  siteDir?: string;
  /** Per-site table set; defaults to DEFAULT_SITE_TABLES. */
  tables?: readonly string[];
  /** Report pending work without writing files. */
  check?: boolean;
  now?: () => number;
}
export interface GenerateSiteMigrationsResult {
  status: 'up-to-date' | 'generated' | 'pending';
  tag?: string;
  statements: string[];
  tables: string[];
  skipped: string[];
}

const pad = (idx: number) => String(idx).padStart(4, '0');
function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

/** Diff two per-site snapshots without drizzle-kit's interactive rename prompts. */
export async function diffSiteSnapshots(
  prev: Snapshot,
  cur: Snapshot
): Promise<string[]> {
  const { generateMigration } = await import('drizzle-kit/api');
  type Kit = Parameters<typeof generateMigration>[0];
  const mid = withoutRemovals(prev, cur);
  // drizzle-kit only prompts when one diff both adds and drops in the same
  // table or schema; splitting removals from additions keeps each side plain.
  const removals =
    JSON.stringify(mid.tables) === JSON.stringify(prev.tables)
      ? []
      : await generateMigration(prev as Kit, mid as Kit);
  return [...removals, ...(await generateMigration(mid as Kit, cur as Kit))];
}

/** prev minus everything cur no longer has (tables, columns and what depends on them). */
export function withoutRemovals(prev: Snapshot, cur: Snapshot): Snapshot {
  const mid = structuredClone(prev);
  const goneTables = new Set<string>();
  for (const key of Object.keys(prev.tables))
    if (!cur.tables[key]) {
      goneTables.add(prev.tables[key]!.name);
      delete mid.tables[key];
    }
  const goneColumns = new Map<string, Set<string>>();
  for (const [key, table] of Object.entries(mid.tables)) {
    const next = cur.tables[key]!;
    const gone = new Set(
      Object.keys(table.columns).filter((c) => !next.columns[c])
    );
    if (!gone.size) continue;
    goneColumns.set(table.name, gone);
    for (const c of gone) delete table.columns[c];
  }
  const touches = (columns: unknown, gone?: Set<string>) =>
    !!gone &&
    Array.isArray(columns) &&
    columns.some((c) =>
      typeof c === 'string'
        ? gone.has(c)
        : gone.has((c as { expression?: string }).expression ?? '')
    );
  for (const table of Object.values(mid.tables) as SnapshotTable[]) {
    const gone = goneColumns.get(table.name);
    for (const [name, fk] of Object.entries(table.foreignKeys))
      if (
        goneTables.has(fk.tableTo) ||
        touches(fk.columnsFrom, gone) ||
        touches(fk.columnsTo, goneColumns.get(fk.tableTo))
      )
        delete table.foreignKeys[name];
    if (!gone) continue;
    for (const field of [
      'indexes',
      'uniqueConstraints',
      'compositePrimaryKeys',
    ] as const) {
      const entries = (table[field] ?? {}) as Record<
        string,
        { columns?: unknown }
      >;
      for (const [name, entry] of Object.entries(entries))
        if (touches(entry.columns, gone)) delete entries[name];
    }
    const checks = (table.checkConstraints ?? {}) as Record<
      string,
      { value?: string }
    >;
    for (const [name, check] of Object.entries(checks))
      if ([...gone].some((c) => check.value?.includes(`"${c}"`)))
        delete checks[name];
  }
  return mid;
}

function renamesTouching(snapshot: Snapshot, tables: Set<string>): string[] {
  const meta = snapshot._meta ?? {};
  const hits: string[] = [];
  for (const kind of ['tables', 'columns'] as const)
    for (const [from, to] of Object.entries(meta[kind] ?? {})) {
      const names = [from, to].map((v) => v.split('.')[1]?.replaceAll('"', ''));
      if (names.some((n) => n && tables.has(n)))
        hits.push(`${kind.slice(0, -1)} ${from} -> ${to}`);
    }
  return hits;
}

export async function generateSiteMigrations(
  options: GenerateSiteMigrationsOptions = {}
): Promise<GenerateSiteMigrationsResult> {
  const root = options.root ?? process.cwd();
  const sharedDir = path.resolve(root, options.sharedDir ?? 'drizzle');
  const siteDir = path.resolve(root, options.siteDir ?? 'drizzle-sites');
  const requested = options.tables ?? DEFAULT_SITE_TABLES;

  const sharedEntries = readJson<{ entries: SharedEntry[] }>(
    path.join(sharedDir, 'meta', '_journal.json')
  ).entries;
  const latest = sharedEntries.at(-1);
  if (!latest) throw new Error('No shared migrations to derive sites from');
  const sharedSnapshot = (idx: number) =>
    readJson<Snapshot>(
      path.join(sharedDir, 'meta', `${pad(idx)}_snapshot.json`)
    );
  const sharedSql = (tag: string) =>
    readFileSync(path.join(sharedDir, `${tag}.sql`), 'utf8');

  const shared = sharedSnapshot(latest.idx);
  const fenced = fencedTablesFromSql(
    sharedEntries.map((e) => sharedSql(e.tag)).join('\n')
  );
  const plan = planSiteTables(shared, requested, fenced);

  const journalFile = path.join(siteDir, 'meta', '_journal.json');
  const journal: SiteJournal = existsSync(journalFile)
    ? readJson<SiteJournal>(journalFile)
    : { version: 1, placeholder: SITE_SCHEMA_PLACEHOLDER, entries: [] };
  if (journal.placeholder !== SITE_SCHEMA_PLACEHOLDER)
    throw new Error(`Unexpected site placeholder ${journal.placeholder}`);
  const last = journal.entries.at(-1);
  const prev = last
    ? readJson<Snapshot>(
        path.join(siteDir, 'meta', `${pad(last.idx)}_snapshot.json`)
      )
    : emptySnapshot(shared, ZERO_ID);

  const fromIdx = last
    ? (sharedEntries.find((e) => e.tag === last.sharedTag)?.idx ?? -1) + 1
    : 0;
  if (last && fromIdx === 0)
    throw new Error(
      `Shared migration ${last.sharedTag} recorded by the site journal is missing`
    );
  const range = sharedEntries.filter((e) => e.idx >= fromIdx);

  const problems: string[] = [];
  const ackFile = path.join(siteDir, 'meta', 'acknowledged.json');
  const acknowledged: Record<string, string> = existsSync(ackFile)
    ? readJson(ackFile)
    : {};
  const tableSet = new Set(plan.tables);
  for (const entry of range) {
    const hits = customSiteStatements(sharedSql(entry.tag), plan.tables);
    if (hits.length && !acknowledged[entry.tag])
      problems.push(
        `${entry.tag} has ${hits.length} custom statement(s) on per-site tables; handle them for sites and record the decision in drizzle-sites/meta/acknowledged.json`
      );
    for (const rename of renamesTouching(sharedSnapshot(entry.idx), tableSet))
      problems.push(
        `${entry.tag} renames ${rename}; per-site renames are not generated, write the change as add, copy, drop`
      );
  }
  for (const table of Object.values(prev.tables))
    if (!tableSet.has(table.name) && shared.tables[`public.${table.name}`])
      problems.push(
        `${table.name} left the per-site set while public still has it; site copies would be dropped with their data`
      );
  if (problems.length)
    throw new Error(
      'Per-site migrations cannot be generated:\n- ' + problems.join('\n- ')
    );

  const cur = buildSiteSnapshot(shared, plan.tables, randomUUID(), prev.id);
  const statements = await diffSiteSnapshots(prev, cur);
  const base = {
    statements,
    tables: plan.tables,
    skipped: plan.skipped,
  };
  if (!statements.length) return { status: 'up-to-date', ...base };
  const idx = (last?.idx ?? -1) + 1;
  const tag = `${pad(idx)}_from_${latest.tag}`;
  if (options.check) return { status: 'pending', tag, ...base };

  mkdirSync(path.join(siteDir, 'meta'), { recursive: true });
  writeFileSync(
    path.join(siteDir, `${tag}.sql`),
    statements.map((s) => s.trim()).join(BREAKPOINT) + '\n'
  );
  writeFileSync(
    path.join(siteDir, 'meta', `${pad(idx)}_snapshot.json`),
    JSON.stringify(cur, null, 2) + '\n'
  );
  journal.entries.push({
    idx,
    tag,
    sharedTag: latest.tag,
    when: (options.now ?? Date.now)(),
    tables: plan.tables,
  });
  writeFileSync(journalFile, JSON.stringify(journal, null, 2) + '\n');
  return { status: 'generated', tag, ...base };
}
