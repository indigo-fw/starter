import {
  canonicalSchemaJson,
  prepareSchemaAddition,
} from '../indigo/schema-addition';
import { generateDrizzleJson } from 'drizzle-kit/api';
import { index, pgTable, text } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

const parent = pgTable('parent', { id: text('id').primaryKey() });
const child = pgTable(
  'child',
  {
    id: text('id').primaryKey(),
    parentId: text('parent_id').references(() => parent.id),
  },
  (table) => [index('child_parent').on(table.parentId)]
);
function pair() {
  const previous = generateDrizzleJson({ parent });
  return {
    previous,
    current: generateDrizzleJson({ parent, child }, previous.id),
  };
}
describe('additive reviewed schema preparation', () => {
  it('prepares exact new tables, foreign keys and indexes with stable source-only content', async () => {
    const { previous, current } = pair(),
      before = canonicalSchemaJson({ previous, current });
    const result = await prepareSchemaAddition(previous, current, ['child']);
    expect(result.tables).toEqual(['child']);
    expect(result.statements).toHaveLength(3);
    expect(result.sql).toContain('REFERENCES "public"."parent"');
    expect(result.previousId).toBe(previous.id);
    expect(JSON.parse(result.snapshot).prevId).toBe(previous.id);
    const fresh = generateDrizzleJson({ parent, child }, previous.id);
    expect(await prepareSchemaAddition(previous, fresh, ['child'])).toEqual(
      result
    );
    expect(canonicalSchemaJson({ previous, current })).toBe(before);
  });
  it('refuses changes to existing tables before diff generation', async () => {
    const { previous, current } = pair();
    const table = current.tables['public.parent'];
    if (!table) throw new Error('Missing parent fixture');
    delete table.columns.id;
    await expect(
      prepareSchemaAddition(previous, current, ['child'])
    ).rejects.toThrow('Existing schema table changed');
  });
  it('refuses deleted existing tables', async () => {
    const { previous, current } = pair();
    delete current.tables['public.parent'];
    await expect(
      prepareSchemaAddition(previous, current, ['child'])
    ).rejects.toThrow('Existing schema table changed');
  });
  it('refuses non-table changes', async () => {
    const { previous, current } = pair();
    current.schemas.extra = 'extra';
    await expect(
      prepareSchemaAddition(previous, current, ['child'])
    ).rejects.toThrow('Non-table schema changed');
  });
  it('refuses wrong ancestry and missing or unexpected tables', async () => {
    const { previous, current } = pair();
    await expect(
      prepareSchemaAddition(previous, current, ['other'])
    ).rejects.toThrow('reviewed set');
    current.prevId = crypto.randomUUID();
    await expect(
      prepareSchemaAddition(previous, current, ['child'])
    ).rejects.toThrow('ancestry');
  });
  it('refuses duplicate, unsafe and empty table declarations', async () => {
    const { previous, current } = pair();
    await expect(
      prepareSchemaAddition(previous, current, ['child', 'child'])
    ).rejects.toThrow('Duplicate');
    await expect(
      prepareSchemaAddition(previous, current, ['child;DROP TABLE parent'])
    ).rejects.toThrow();
    await expect(
      prepareSchemaAddition(previous, current, [])
    ).rejects.toThrow();
  });
  it('refuses unsupported snapshots and non-public schema aliases', async () => {
    const { previous, current } = pair();
    await expect(
      prepareSchemaAddition({ ...previous, dialect: 'mysql' }, current, [
        'child',
      ])
    ).rejects.toThrow();
    const changed = structuredClone(current);
    const table = changed.tables['public.child'];
    if (!table) throw new Error('Missing fixture table');
    delete changed.tables['public.child'];
    changed.tables['other.child'] = table;
    await expect(
      prepareSchemaAddition(previous, changed, ['child'])
    ).rejects.toThrow('table schema');
  });
});
