import { readPostgresStagedRows } from '../postgres-staged-read';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';

import type { DrizzleDBOrTx } from '@/server/db';

const dialect = new PgDialect();
const selection = {
  schema: 'public',
  table: 'staged_records',
  predicate: sql`r.owner_id = ${'owner'}`,
  orderBy: sql`r.ordinal`,
  maximumRows: 1000,
  maximumBytes: 1024 * 1024,
};
function fixture(
  values: unknown[],
  options: {
    isolation?: string;
    timezone?: string;
    fetchFailure?: boolean;
    closeFailure?: boolean;
    declareFailure?: boolean;
    oversizedPage?: boolean;
  } = {}
) {
  const statements: { sql: string; params: unknown[] }[] = [];
  let offset = 0;
  const tx = {
    execute: async (query: SQL) => {
      const statement = dialect.sqlToQuery(query);
      statements.push(statement);
      if (statement.sql.includes('transaction_isolation'))
        return [
          {
            isolation: options.isolation ?? 'repeatable read',
            timezone: options.timezone ?? 'UTC',
          },
        ];
      if (statement.sql.startsWith('FETCH')) {
        if (options.fetchFailure) throw new Error('Fixture fetch failure');
        const page = values.slice(
          offset,
          offset + (options.oversizedPage ? 501 : 500)
        );
        offset += page.length;
        return page.map((value) => ({ value }));
      }
      if (statement.sql.trim().startsWith('DECLARE') && options.declareFailure)
        throw new Error('Fixture declaration failure');
      if (statement.sql.startsWith('CLOSE') && options.closeFailure)
        throw new Error('Fixture close failure');
      return [];
    },
  } as unknown as DrizzleDBOrTx;
  return { tx, statements };
}
const identity = (value: Record<string, unknown>) => value;

it('projects complete pages in native order, retaining duplicates and exact UTF8 JSON accounting', async () => {
  const values = Array.from({ length: 605 }, (_, index) => ({
    ordinal: index % 503,
    body: 'a😀\n',
  }));
  const { tx, statements } = fixture(values);
  let projected = 0;
  const result = await readPostgresStagedRows(
    tx,
    { ...selection, projection: sql`to_jsonb(r)` },
    (row) => {
      projected++;
      if ([1, 500, 501, 605].includes(projected))
        expect(
          statements.filter((item) => item.sql.startsWith('FETCH'))
        ).toHaveLength(projected <= 500 ? 1 : 2);
      return { ordinal: row.ordinal, text: row.body };
    }
  );
  expect(result.rows).toEqual(
    values.map(({ ordinal, body }) => ({ ordinal, text: body }))
  );
  expect(result.encodedBytes).toBe(
    Buffer.byteLength(JSON.stringify(result.rows))
  );
  const declarations = statements.filter((item) =>
    item.sql.trim().startsWith('DECLARE')
  );
  expect(declarations).toHaveLength(1);
  expect(declarations[0]?.sql).toContain('ORDER BY r.ordinal LIMIT');
  expect(declarations[0]?.params).toEqual(['owner', 1001]);
  expect(statements.at(-1)?.sql).toMatch(
    /^CLOSE "indigo_staged_read_[a-f0-9]{32}"$/
  );
  expect(
    statements.every(
      (item) => !/\b(?:INSERT|UPDATE|DELETE|CREATE|DROP)\b/.test(item.sql)
    )
  ).toBe(true);
});

it('reads empty and exact-full-page selections without silently truncating the next row', async () => {
  for (const count of [0, 1, 500, 1000]) {
    const values = Array.from({ length: count }, (_, id) => ({ id }));
    const { tx, statements } = fixture(values);
    expect(
      (await readPostgresStagedRows(tx, selection, identity)).rows
    ).toEqual(values);
    expect(
      statements.filter((item) => item.sql.startsWith('FETCH'))
    ).toHaveLength(Math.floor(count / 500) + 1);
  }
  const { tx, statements } = fixture(
    Array.from({ length: 1001 }, (_, id) => ({ id }))
  );
  await expect(readPostgresStagedRows(tx, selection, identity)).rejects.toThrow(
    'Complete bounded'
  );
  expect(statements.at(-1)?.sql).toMatch(/^CLOSE /);
});

it('enforces the complete projected byte bound, including commas, after projection', async () => {
  const values = [{ body: '😀' }, { body: '\\"' }];
  const expected = values.map((row) => ({ text: row.body }));
  const bytes = Buffer.byteLength(JSON.stringify(expected));
  expect(
    (
      await readPostgresStagedRows(
        fixture(values).tx,
        { ...selection, maximumBytes: bytes },
        (row) => ({ text: row.body })
      )
    ).rows
  ).toEqual(expected);
  const { tx, statements } = fixture(values);
  await expect(
    readPostgresStagedRows(
      tx,
      { ...selection, maximumBytes: bytes - 1 },
      (row) => ({ text: row.body })
    )
  ).rejects.toThrow('Complete bounded');
  expect(statements.at(-1)?.sql).toMatch(/^CLOSE /);
  const shrinking = fixture([{ body: 'x'.repeat(10000) }]);
  expect(
    (
      await readPostgresStagedRows(
        shrinking.tx,
        { ...selection, maximumBytes: 4 },
        () => ({})
      )
    ).rows
  ).toEqual([{}]);
});

it('refuses fetch, projection, shape and closure failures without reporting partial success', async () => {
  for (const options of [
    { fetchFailure: true },
    { closeFailure: true },
    { oversizedPage: true },
  ]) {
    const { tx, statements } = fixture(
      Array.from({ length: 501 }, (_, id) => ({ id })),
      options
    );
    await expect(
      readPostgresStagedRows(tx, selection, identity)
    ).rejects.toThrow('Complete bounded');
    expect(statements.at(-1)?.sql).toMatch(/^CLOSE /);
  }
  for (const values of [[null], ['raw'], [[]], [{ '': true }]]) {
    const { tx, statements } = fixture(values);
    await expect(
      readPostgresStagedRows(tx, selection, identity)
    ).rejects.toThrow('Complete bounded');
    expect(statements.at(-1)?.sql).toMatch(/^CLOSE /);
  }
  const { tx, statements } = fixture([{ id: 1 }]);
  await expect(
    readPostgresStagedRows(tx, selection, () => {
      throw new Error('Private callback text');
    })
  ).rejects.toThrow('Complete bounded');
  expect(statements.at(-1)?.sql).toMatch(/^CLOSE /);
});

it('requires constrained identifiers, a borrowed consistent UTC transaction and bounded inputs', async () => {
  for (const changed of [
    { schema: 'public;drop' },
    { table: 'bad.table' },
    { maximumRows: 0 },
    { maximumRows: 250001 },
    { maximumBytes: 1 },
    { maximumBytes: 256 * 1024 * 1024 + 1 },
  ]) {
    const { tx, statements } = fixture([]);
    await expect(
      readPostgresStagedRows(tx, { ...selection, ...changed }, identity)
    ).rejects.toThrow('Complete bounded');
    expect(statements).toHaveLength(0);
  }
  const root = fixture([]);
  await expect(
    readPostgresStagedRows(
      Object.assign({}, root.tx, { $client: {} }),
      selection,
      identity
    )
  ).rejects.toThrow('Complete bounded');
  expect(root.statements).toHaveLength(0);
  for (const changed of [
    { isolation: 'read committed' },
    { timezone: 'Europe/Prague' },
  ]) {
    const { tx, statements } = fixture([], changed);
    await expect(
      readPostgresStagedRows(tx, selection, identity)
    ).rejects.toThrow('Complete bounded');
    expect(statements).toHaveLength(1);
  }
  const refused = fixture([], { declareFailure: true });
  await expect(
    readPostgresStagedRows(refused.tx, selection, identity)
  ).rejects.toThrow('Complete bounded');
  expect(
    refused.statements.some(
      (item) => item.sql.startsWith('FETCH') || item.sql.startsWith('CLOSE')
    )
  ).toBe(false);
});
