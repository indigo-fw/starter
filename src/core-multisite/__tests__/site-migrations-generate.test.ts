// @vitest-environment node
import { generateSiteMigrations } from '../lib/site-migrations-generate';
import { DEFAULT_SITE_TABLES, type Snapshot } from '../lib/site-tables';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const repoDrizzle = path.join(process.cwd(), 'drizzle');
const repoJournal = JSON.parse(
  readFileSync(path.join(repoDrizzle, 'meta', '_journal.json'), 'utf8')
) as { entries: { idx: number; tag: string }[] };
const latest = repoJournal.entries.at(-1)!;
const realSnapshot = readFileSync(
  path.join(
    repoDrizzle,
    'meta',
    `${String(latest.idx).padStart(4, '0')}_snapshot.json`
  ),
  'utf8'
);
// All real shared SQL in one file keeps fence detection realistic.
const realSql = repoJournal.entries
  .map((e) => readFileSync(path.join(repoDrizzle, `${e.tag}.sql`), 'utf8'))
  .join('\n--> statement-breakpoint\n');

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/** A synthetic project whose shared history starts at the real latest snapshot. */
function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'site-gen-'));
  roots.push(root);
  mkdirSync(path.join(root, 'drizzle', 'meta'), { recursive: true });
  const entries: { idx: number; tag: string }[] = [];
  const add = (tag: string, snapshot: Snapshot | string, sql: string) => {
    const idx = entries.length;
    const full = `${String(idx).padStart(4, '0')}_${tag}`;
    entries.push({ idx, tag: full });
    writeFileSync(path.join(root, 'drizzle', `${full}.sql`), sql);
    writeFileSync(
      path.join(
        root,
        'drizzle',
        'meta',
        `${String(idx).padStart(4, '0')}_snapshot.json`
      ),
      typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot)
    );
    writeFileSync(
      path.join(root, 'drizzle', 'meta', '_journal.json'),
      JSON.stringify({ version: '7', dialect: 'postgresql', entries })
    );
  };
  add('baseline', realSnapshot, realSql);
  const next = (change: (s: Snapshot) => void) => {
    const s = JSON.parse(realSnapshot) as Snapshot;
    change(s);
    return s;
  };
  return {
    root,
    add,
    next,
    generate: (opts = {}) =>
      generateSiteMigrations({ root, now: () => 1, ...opts }),
  };
}
const posts = (s: Snapshot) => s.tables['public.cms_posts']!;

describe('per-site migration generator', () => {
  it('writes a baseline, then only the change, and reports up to date', async () => {
    const p = project();
    const baseline = await p.generate();
    expect(baseline.status).toBe('generated');
    expect(baseline.tag).toBe('0000_from_0000_baseline');
    expect(baseline.tables).toEqual([...DEFAULT_SITE_TABLES].sort());
    expect(
      baseline.statements.filter((s) => s.startsWith('CREATE TABLE'))
    ).toHaveLength(DEFAULT_SITE_TABLES.length);
    expect((await p.generate()).status).toBe('up-to-date');

    p.add(
      'probe_column',
      p.next((s) => {
        posts(s).columns.probe = {
          name: 'probe',
          type: 'text',
          primaryKey: false,
          notNull: false,
        };
      }),
      'ALTER TABLE "cms_posts" ADD COLUMN "probe" text;'
    );
    const check = await p.generate({ check: true });
    expect(check.status).toBe('pending');
    expect(
      existsSync(path.join(p.root, 'drizzle-sites', `${check.tag}.sql`))
    ).toBe(false);

    const upgrade = await p.generate();
    expect(upgrade.tag).toBe('0001_from_0001_probe_column');
    expect(upgrade.statements).toEqual([
      'ALTER TABLE "indigo_site"."cms_posts" ADD COLUMN "probe" text;',
    ]);
    const journal = JSON.parse(
      readFileSync(
        path.join(p.root, 'drizzle-sites', 'meta', '_journal.json'),
        'utf8'
      )
    );
    expect(
      journal.entries.map((e: { sharedTag: string }) => e.sharedTag)
    ).toEqual(['0000_baseline', '0001_probe_column']);
    expect(readdirSync(path.join(p.root, 'drizzle-sites')).sort()).toEqual([
      '0000_from_0000_baseline.sql',
      '0001_from_0001_probe_column.sql',
      'meta',
    ]);
  }, 120_000);

  it('handles a drop and an add in one shared migration without prompting', async () => {
    const p = project();
    await p.generate();
    p.add(
      'swap_and_drop',
      p.next((s) => {
        delete posts(s).columns.seo_title;
        posts(s).columns.seo_heading = {
          name: 'seo_heading',
          type: 'varchar(100)',
          primaryKey: false,
          notNull: false,
        };
        delete s.tables['public.cms_docs'];
      }),
      'ALTER TABLE "cms_posts" DROP COLUMN "seo_title";'
    );
    const result = await p.generate();
    const sql = result.statements.join('\n');
    expect(sql).toContain('DROP TABLE "indigo_site"."cms_docs"');
    expect(sql).toContain(
      'ALTER TABLE "indigo_site"."cms_posts" DROP COLUMN "seo_title"'
    );
    expect(sql).toContain(
      'ALTER TABLE "indigo_site"."cms_posts" ADD COLUMN "seo_heading" varchar(100)'
    );
    // Removals come first, so the add never meets the dropped column.
    expect(sql.indexOf('DROP COLUMN')).toBeLessThan(sql.indexOf('ADD COLUMN'));
    expect(result.skipped).toEqual(['cms_docs']);
  }, 120_000);

  it('refuses renames, unacknowledged custom statements and shrinking the set', async () => {
    const renamed = project();
    await renamed.generate();
    renamed.add(
      'rename',
      renamed.next((s) => {
        s._meta = {
          columns: {
            '"public"."cms_posts"."title"': '"public"."cms_posts"."headline"',
          },
        };
      }),
      'ALTER TABLE "cms_posts" RENAME COLUMN "title" TO "headline";'
    );
    await expect(renamed.generate()).rejects.toThrow(/renames column/);

    const custom = project();
    await custom.generate();
    custom.add(
      'backfill',
      realSnapshot,
      'UPDATE cms_posts SET noindex = false;'
    );
    await expect(custom.generate()).rejects.toThrow(
      /0001_backfill has 1 custom statement/
    );
    writeFileSync(
      path.join(custom.root, 'drizzle-sites', 'meta', 'acknowledged.json'),
      JSON.stringify({
        '0001_backfill': 'default already false on new site tables',
      })
    );
    expect((await custom.generate()).status).toBe('up-to-date');

    const shrink = project();
    await shrink.generate();
    await expect(
      shrink.generate({
        tables: DEFAULT_SITE_TABLES.filter((t) => t !== 'cms_docs'),
      })
    ).rejects.toThrow(
      /cms_docs left the per-site set while public still has it/
    );
  }, 120_000);
});

// Projects that installed core-multisite commit drizzle-sites/; a shared
// schema change that alters per-site tables must come with its site migration.
describe.skipIf(!existsSync(path.join(process.cwd(), 'drizzle-sites')))(
  'committed per-site migrations',
  () => {
    it('match the shared history', async () => {
      const result = await generateSiteMigrations({ check: true });
      expect(result.status, 'run bun run db:generate:sites').toBe('up-to-date');
    }, 120_000);
  }
);
