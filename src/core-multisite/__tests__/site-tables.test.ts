// @vitest-environment node
import {
  DEFAULT_SITE_TABLES,
  SITE_SCHEMA_PLACEHOLDER,
  SiteTableError,
  type Snapshot,
  buildSiteSnapshot,
  copyOrder,
  customSiteStatements,
  fencedTablesFromSql,
  planSiteTables,
  siteStatement,
} from '../lib/site-tables';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const drizzleDir = path.join(process.cwd(), 'drizzle');
const journal = JSON.parse(
  readFileSync(path.join(drizzleDir, 'meta', '_journal.json'), 'utf8')
) as { entries: { idx: number; tag: string }[] };
const latest = journal.entries.at(-1)!;
const shared = JSON.parse(
  readFileSync(
    path.join(
      drizzleDir,
      'meta',
      `${String(latest.idx).padStart(4, '0')}_snapshot.json`
    ),
    'utf8'
  )
) as Snapshot;
const sharedSql = journal.entries
  .map((e) => readFileSync(path.join(drizzleDir, `${e.tag}.sql`), 'utf8'))
  .join('\n');

function table(
  name: string,
  fks: { to: string; column?: string }[] = [],
  columns: Record<string, unknown> = {}
) {
  return {
    name,
    schema: '',
    columns: {
      id: { name: 'id', type: 'uuid', primaryKey: true, notNull: true },
      ...columns,
    },
    foreignKeys: Object.fromEntries(
      fks.map((fk) => [
        `${name}_${fk.to}_fk`,
        {
          name: `${name}_${fk.to}_fk`,
          tableFrom: name,
          tableTo: fk.to,
          columnsFrom: [fk.column ?? `${fk.to}_id`],
          columnsTo: ['id'],
          onDelete: 'cascade',
          onUpdate: 'no action',
        },
      ])
    ),
    indexes: {},
    compositePrimaryKeys: {},
    uniqueConstraints: {},
    policies: {},
    checkConstraints: {},
    isRLSEnabled: false,
  };
}
function snapshot(...tables: ReturnType<typeof table>[]): Snapshot {
  return {
    ...shared,
    tables: Object.fromEntries(tables.map((t) => [`public.${t.name}`, t])),
  };
}

describe('per-site table set', () => {
  it('accepts the default set against the current shared history, with no fenced table in it', () => {
    const fenced = fencedTablesFromSql(sharedSql);
    expect(fenced.has('session')).toBe(true);
    if ('public.chat_messages' in shared.tables)
      expect(fenced.has('chat_messages')).toBe(true);
    expect(fenced.has('cms_site_members')).toBe(true);
    const plan = planSiteTables(shared, DEFAULT_SITE_TABLES, fenced);
    expect(plan.tables).toEqual([...DEFAULT_SITE_TABLES].sort());
    expect(plan.skipped).toEqual([]);
    expect(plan.tables.filter((t) => fenced.has(t))).toEqual([]);
  });

  it('rejects a shared table pointing into the set, fenced tables, shared sequences and bad names', () => {
    const shot = snapshot(
      table('user'),
      table('posts', [{ to: 'user', column: 'author_id' }]),
      table('comments', [{ to: 'posts' }]),
      table('counters', [], {
        n: { name: 'n', type: 'integer', default: "nextval('counters_n_seq')" },
      }),
      table('prefs', [{ to: 'user' }])
    );
    try {
      planSiteTables(
        shot,
        ['posts', 'counters', 'prefs', 'Bad-Name'],
        new Set(['prefs'])
      );
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SiteTableError);
      const problems = (error as SiteTableError).problems.join('\n');
      expect(problems).toMatch(
        /shared table comments references per-site posts/
      );
      expect(problems).toMatch(/prefs carries an account write fence/);
      expect(problems).toMatch(/counters\.n draws from a sequence/);
      expect(problems).toMatch(/invalid table name Bad-Name/);
    }
    // Including the referencing table closes the set; absent tables are only reported.
    expect(
      planSiteTables(shot, ['posts', 'comments', 'not_installed'], new Set())
    ).toEqual({ tables: ['comments', 'posts'], skipped: ['not_installed'] });
  });

  it('keeps foreign keys into the set inside the site and the rest on public', () => {
    const shot = snapshot(
      table('user'),
      table('posts', [{ to: 'user', column: 'author_id' }]),
      table('attachments', [{ to: 'posts' }])
    );
    const site = buildSiteSnapshot(shot, ['posts', 'attachments'], 'a', 'b');
    expect(Object.keys(site.tables).sort()).toEqual([
      `${SITE_SCHEMA_PLACEHOLDER}.attachments`,
      `${SITE_SCHEMA_PLACEHOLDER}.posts`,
    ]);
    const fk = (t: string) =>
      Object.values(
        site.tables[`${SITE_SCHEMA_PLACEHOLDER}.${t}`]!.foreignKeys
      )[0]!;
    expect(fk('posts').schemaTo).toBe('public');
    expect(fk('attachments').schemaTo).toBe(SITE_SCHEMA_PLACEHOLDER);
    // The shared snapshot is not modified.
    expect(shot.tables['public.posts']!.schema).toBe('');
  });

  it('flags custom shared statements that touch per-site tables', () => {
    const sql = [
      'ALTER TABLE "cms_posts" ADD COLUMN "x" text;',
      'UPDATE cms_posts SET x = title;',
      'CREATE TRIGGER t BEFORE INSERT ON "cms_terms" FOR EACH ROW EXECUTE FUNCTION f();',
      'UPDATE chat_messages SET x = 1;',
      'UPDATE cms_posts_archive SET x = 1;',
    ].join('\n--> statement-breakpoint\n');
    expect(customSiteStatements(sql, ['cms_posts', 'cms_terms'])).toEqual([
      'UPDATE cms_posts SET x = title;',
      'CREATE TRIGGER t BEFORE INSERT ON "cms_terms" FOR EACH ROW EXECUTE FUNCTION f();',
    ]);
  });
});

describe('per-site statements', () => {
  const create = `CREATE TABLE "${SITE_SCHEMA_PLACEHOLDER}"."posts" ("author_id" text);`;
  const fk = `ALTER TABLE "${SITE_SCHEMA_PLACEHOLDER}"."posts" ADD CONSTRAINT "f" FOREIGN KEY ("author_id") REFERENCES "public"."user"("id");`;

  it('substitutes the site schema and keeps public foreign key targets', () => {
    expect(siteStatement(create, 'site_alpha')).toBe(
      'CREATE TABLE "site_alpha"."posts" ("author_id" text);'
    );
    expect(siteStatement(fk, 'site_alpha')).toContain(
      'ALTER TABLE "site_alpha"."posts"'
    );
    expect(siteStatement(fk, 'site_alpha')).toContain(
      'REFERENCES "public"."user"'
    );
  });

  it('refuses anything that could change public or an invalid schema', () => {
    for (const statement of [
      'CREATE TABLE "posts" ("id" text);',
      `${create} DROP TABLE "public"."user";`,
      `ALTER TABLE "public"."user" ADD COLUMN "x" text; ${create}`,
      `${create} UPDATE public.user SET name = 'x';`,
    ])
      expect(() => siteStatement(statement, 'site_alpha')).toThrow(
        /does not target the site schema|only reference public/
      );
    for (const schema of ['public', 'site_A', 'site_x"; DROP', ''])
      expect(() => siteStatement(create, schema)).toThrow(
        /Invalid schema name/
      );
  });
});

describe('copy order', () => {
  it('puts referenced tables first, ignores self references and refuses cycles', () => {
    expect(
      copyOrder(
        ['b_child', 'a_grandchild', 'c_parent', 'd_free'],
        [
          ['b_child', 'c_parent'],
          ['a_grandchild', 'b_child'],
          ['c_parent', 'c_parent'],
          ['b_child', 'user'],
        ]
      )
    ).toEqual(['c_parent', 'd_free', 'b_child', 'a_grandchild']);
    expect(() =>
      copyOrder(
        ['x', 'y'],
        [
          ['x', 'y'],
          ['y', 'x'],
        ]
      )
    ).toThrow(/cycle: x, y/);
  });
});
