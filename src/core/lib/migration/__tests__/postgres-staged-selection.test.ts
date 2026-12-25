import {
  type MigrationObservation,
  installMigrationObserver,
} from '../migration-observer';
import { verifyPostgresStagedSelection } from '../postgres-staged-selection';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';

import type { DrizzleDBOrTx } from '@/server/db';

const dialect = new PgDialect();
const rows = Array.from({ length: 605 }, (_, index) => ({
  body: String(index % 503).padEnd(2048, 'x'),
}));
function fixture(
  options: {
    actual?: { value: string | null }[];
    customType?: boolean;
    overflow?: boolean;
    scalarMatch?: boolean;
    fetchFailure?: boolean;
    closeFailure?: boolean;
    isolation?: string;
  } = {}
) {
  const statements: { sql: string; params: unknown[] }[] = [];
  let offset = 0;
  const actual =
    options.actual ??
    rows.map((row) => ({ value: JSON.stringify(row) })).reverse();
  const tx = {
    execute: async (query: SQL) => {
      const statement = dialect.sqlToQuery(query);
      statements.push(statement);
      if (statement.sql.includes('transaction_isolation'))
        return [
          {
            isolation: options.isolation ?? 'repeatable read',
            timezone: 'UTC',
          },
        ];
      if (statement.sql.includes('information_schema.columns'))
        return [
          {
            column_name: 'body',
            data_type: options.customType ? 'USER-DEFINED' : 'text',
          },
        ];
      if (statement.sql.includes('expected AS MATERIALIZED')) {
        const encoded = statement.params.find(
          (value): value is string =>
            typeof value === 'string' && value.startsWith('[{')
        );
        if (!encoded) throw new Error('Missing bounded page');
        const page: { body: string }[] = JSON.parse(encoded);
        return page.map((row) => ({
          value: options.overflow ? null : JSON.stringify(row),
        }));
      }
      if (statement.sql.includes('SELECT NOT EXISTS'))
        return [{ matches: options.scalarMatch ?? true }];
      if (statement.sql.startsWith('FETCH')) {
        if (options.fetchFailure) throw new Error('Lost fetch');
        const page = actual.slice(offset, offset + 500);
        offset += page.length;
        return page;
      }
      if (statement.sql.startsWith('CLOSE') && options.closeFailure)
        throw new Error('Lost close');
      return [];
    },
  } as unknown as DrizzleDBOrTx;
  return { tx, statements };
}
const selection = {
  schema: 'public',
  table: 'predecessor',
  rows,
  maximumRows: 1000,
  predicate: sql`true`,
};

it('observes the complete native comparison without changing success, failure or cursor cleanup', async () => {
  const events: Readonly<MigrationObservation>[] = [];
  const dispose = installMigrationObserver((event) => {
    events.push(event);
    throw new Error('Diagnostic receiver failure');
  });
  try {
    const exact = fixture();
    await verifyPostgresStagedSelection(exact.tx, selection);
    const refused = fixture({ fetchFailure: true });
    await expect(
      verifyPostgresStagedSelection(refused.tx, selection)
    ).rejects.toThrow('Exact staged');
    expect(exact.statements.at(-1)?.sql).toMatch(/^CLOSE /);
    expect(refused.statements.at(-1)?.sql).toMatch(/^CLOSE /);
    expect(events.map((event) => event.kind)).toEqual([
      'enter',
      'leave',
      'enter',
      'leave',
    ]);
    expect(
      events.every((event) => event.label === 'native.predecessor.compare')
    ).toBe(true);
    expect(events[0]?.span).toBe(events[1]?.span);
    expect(events[2]?.span).toBe(events[3]?.span);
  } finally {
    dispose();
  }
});

it('pages native normalization and compares the complete multiset without a whole input parameter', async () => {
  const { tx, statements } = fixture();
  await verifyPostgresStagedSelection(tx, selection);
  const pages = statements.filter((query) =>
    query.sql.includes('expected AS MATERIALIZED')
  );
  expect(pages.length).toBeGreaterThan(1);
  for (const page of pages) {
    const encoded = page.params.find(
      (value): value is string =>
        typeof value === 'string' && value.startsWith('[{')
    );
    expect(encoded).toBeDefined();
    expect(Buffer.byteLength(encoded ?? '')).toBeLessThanOrEqual(1024 * 1024);
  }
  expect(
    statements.some((query) => query.sql.includes('SELECT NOT EXISTS'))
  ).toBe(false);
  expect(
    statements.filter((query) => query.sql.startsWith('FETCH'))
  ).toHaveLength(2);
  expect(statements.at(-1)?.sql).toMatch(
    /^CLOSE "indigo_predecessor_[a-f0-9]{32}"$/
  );
  expect(
    statements.every(
      (query) => !/\b(?:INSERT|UPDATE|DELETE|CREATE|DROP)\b/.test(query.sql)
    )
  ).toBe(true);
});

it('refuses changed duplicate counts, missing/extra rows, unknown values and bounded-output refusal, always closing its cursor', async () => {
  const actual = rows.map((row) => ({ value: JSON.stringify(row) }));
  for (const changed of [
    actual.slice(1),
    [...actual, actual[0]],
    actual.map((row, index) =>
      index === 0 ? { value: JSON.stringify(rows[1]) } : row
    ),
    actual.map((row, index) => (index === 0 ? { value: 'unknown' } : row)),
    actual.map((row, index) => (index === 0 ? { value: null } : row)),
  ]) {
    const { tx, statements } = fixture({
      actual: changed.filter((row) => row !== undefined),
    });
    await expect(verifyPostgresStagedSelection(tx, selection)).rejects.toThrow(
      'Exact staged'
    );
    expect(statements.at(-1)?.sql).toMatch(/^CLOSE /);
  }
});

it('does not accept fetch or cursor-close failure as a successful proof', async () => {
  for (const options of [{ fetchFailure: true }, { closeFailure: true }]) {
    const { tx, statements } = fixture(options);
    await expect(verifyPostgresStagedSelection(tx, selection)).rejects.toThrow(
      'Exact staged'
    );
    expect(statements.at(-1)?.sql).toMatch(/^CLOSE /);
  }
});

it('preserves the scalar path for small/custom-codec selections and native output expansion', async () => {
  for (const options of [{ customType: true }, { overflow: true }]) {
    const { tx, statements } = fixture(options);
    await verifyPostgresStagedSelection(tx, selection);
    expect(
      statements.some((query) => query.sql.includes('SELECT NOT EXISTS'))
    ).toBe(true);
    expect(statements.some((query) => query.sql.includes('DECLARE'))).toBe(
      false
    );
  }
  const { tx, statements } = fixture({ scalarMatch: false });
  await expect(
    verifyPostgresStagedSelection(tx, { ...selection, rows: rows.slice(0, 1) })
  ).rejects.toThrow('Exact staged');
  expect(statements.at(-1)?.sql).toContain('EXCEPT ALL');
});

it('retains root, transaction, column completeness, row and aggregate byte refusals', async () => {
  const { tx, statements } = fixture();
  await expect(
    verifyPostgresStagedSelection(
      Object.assign({}, tx, { $client: {} }),
      selection
    )
  ).rejects.toThrow('Exact staged');
  expect(statements).toHaveLength(0);
  await expect(
    verifyPostgresStagedSelection(
      fixture({ isolation: 'read committed' }).tx,
      selection
    )
  ).rejects.toThrow('Exact staged');
  for (const invalid of [
    { ...selection, maximumRows: 1 },
    { ...selection, rows: [{ unknown: 'value' }] },
    {
      ...selection,
      rows: Array.from({ length: 65 }, () => ({
        body: 'x'.repeat(2 * 1024 * 1024),
      })),
    },
  ])
    await expect(verifyPostgresStagedSelection(tx, invalid)).rejects.toThrow(
      'Exact staged'
    );
});
