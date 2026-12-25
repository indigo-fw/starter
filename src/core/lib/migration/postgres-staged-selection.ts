import { beginMigrationObservation } from './migration-observer';
import type { PostgresCopyRow } from './postgres-copy';
import { TRPCError } from '@trpc/server';
import { type SQL, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import type { DrizzleDBOrTx } from '@/server/db';

export interface PostgresStagedSelection {
  schema: string;
  table: string;
  /** Trusted application SQL against alias r, never a customer-supplied SQL string. */
  predicate: SQL;
  rows: readonly PostgresCopyRow[];
  maximumRows: number;
}
function fail(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      'Exact staged PostgreSQL predecessor differs or exceeds reviewed bounds',
  });
}
const maximumBytes = 128 * 1024 * 1024;
const pageBytes = 1024 * 1024;
const pageRows = 500;

/** Compare a decoded predecessor in the same borrowed transaction through native codecs. No data is written or returned to the caller. */
export async function verifyPostgresStagedSelection(
  tx: DrizzleDBOrTx,
  selection: PostgresStagedSelection
): Promise<void> {
  const finishObservation = beginMigrationObservation(
    'native.predecessor.compare'
  );
  try {
    if ('$client' in tx) fail();
    const identifier = z
        .string()
        .min(1)
        .max(63)
        .regex(/^[a-z_][a-z0-9_]*$/),
      schema = identifier.parse(selection.schema),
      table = identifier.parse(selection.table),
      maximum = z
        .number()
        .int()
        .min(1)
        .max(250000)
        .parse(selection.maximumRows),
      rows = z
        .array(
          z.record(
            identifier,
            z
              .string()
              .max(2 * 1024 * 1024)
              .nullable()
          )
        )
        .max(maximum)
        .parse(selection.rows);
    let encodedBytes = 2;
    for (let index = 0; index < rows.length; index++) {
      encodedBytes += Buffer.byteLength(JSON.stringify(rows[index]));
      if (index) encodedBytes++;
      if (encodedBytes > maximumBytes) fail();
    }
    const [scope] = await tx.execute<{ isolation: string; timezone: string }>(
      sql`SELECT current_setting('transaction_isolation') isolation,current_setting('TimeZone') timezone LIMIT 1`
    );
    if (
      !scope ||
      !['repeatable read', 'serializable'].includes(scope.isolation) ||
      scope.timezone !== 'UTC'
    )
      fail();
    const columns = await tx.execute<{
      column_name: string;
      data_type: string;
    }>(sql`
      SELECT column_name,data_type FROM information_schema.columns WHERE table_schema=${schema} AND table_name=${table}
      ORDER BY ordinal_position LIMIT 257`);
    if (!columns.length || columns.length > 256) fail();
    const names = columns.map((column) => column.column_name);
    for (const row of rows)
      if (
        Object.keys(row).length !== names.length ||
        names.some((name) => !Object.hasOwn(row, name))
      )
        fail();
    const relation = sql`${sql.identifier(schema)}.${sql.identifier(table)}`;
    let expectedJson: SQL = sql`'{}'::jsonb`,
      actualJson: SQL = sql`'{}'::jsonb`;
    for (const column of columns) {
      if (column.data_type === 'jsonb') {
        expectedJson = sql`(${expectedJson}||jsonb_build_object(${column.column_name}::text,(raw.value->>${column.column_name})::jsonb::text))`;
        actualJson = sql`(${actualJson}||jsonb_build_object(${column.column_name}::text,r.${sql.identifier(column.column_name)}::text))`;
      }
      if (column.data_type === 'json') {
        expectedJson = sql`(${expectedJson}||jsonb_build_object(${column.column_name}::text,raw.value->>${column.column_name}))`;
        actualJson = sql`(${actualJson}||jsonb_build_object(${column.column_name}::text,r.${sql.identifier(column.column_name)}::text))`;
      }
    }
    // Small or custom-codec selections retain the original scalar proof. Large
    // built-in selections avoid binding a complete archive-sized JSON string.
    const scalar = async () => {
      const encoded = JSON.stringify(rows);
      const [result] = await tx.execute<{ matches: boolean }>(sql`
      WITH raw AS (SELECT value FROM jsonb_array_elements(${encoded}::jsonb)),
      expected AS (SELECT (to_jsonb(jsonb_populate_record(NULL::${relation},raw.value))||${expectedJson})::text value FROM raw),
      actual AS (SELECT (to_jsonb(r)||${actualJson})::text value FROM ${relation} r WHERE ${selection.predicate} LIMIT ${maximum + 1})
      SELECT NOT EXISTS((SELECT value FROM expected EXCEPT ALL SELECT value FROM actual)
        UNION ALL (SELECT value FROM actual EXCEPT ALL SELECT value FROM expected)) matches LIMIT 1`);
      if (result?.matches !== true) fail();
    };
    if (
      encodedBytes <= pageBytes ||
      columns.some((column) =>
        ['USER-DEFINED', 'ARRAY'].includes(column.data_type)
      )
    ) {
      await scalar();
      return;
    }

    const expected = new Map<string, number>();
    let canonicalBytes = 0;
    for (let offset = 0; offset < rows.length;) {
      const page: PostgresCopyRow[] = [];
      let bytes = 2;
      while (offset < rows.length && page.length < pageRows) {
        const row = rows[offset];
        if (!row) fail();
        const size =
          Buffer.byteLength(JSON.stringify(row)) + (page.length ? 1 : 0);
        if (page.length && bytes + size > pageBytes) break;
        page.push(row);
        offset++;
        bytes += size;
      }
      const normalized = await tx.execute<{ value: string | null }>(sql`
        WITH raw AS (SELECT value FROM jsonb_array_elements(${JSON.stringify(page)}::jsonb)),
        expected AS MATERIALIZED (SELECT (to_jsonb(jsonb_populate_record(NULL::${relation},raw.value))||${expectedJson})::text value FROM raw)
        SELECT CASE WHEN sum(octet_length(value)) OVER () <= ${maximumBytes - canonicalBytes}
          THEN value ELSE NULL END value FROM expected LIMIT ${pageRows + 1}`);
      if (normalized.length !== page.length) fail();
      if (normalized.some((row) => row.value === null)) {
        // Native normalization can expand valid input. Preserve the old accepted
        // domain instead of adding a smaller canonical-output limit.
        expected.clear();
        await scalar();
        return;
      }
      for (const row of normalized) {
        if (typeof row.value !== 'string') fail();
        canonicalBytes += Buffer.byteLength(row.value);
        if (canonicalBytes > maximumBytes) fail();
        expected.set(row.value, (expected.get(row.value) ?? 0) + 1);
      }
    }

    const cursor = sql.identifier(
      'indigo_predecessor_' + randomUUID().replaceAll('-', '')
    );
    await tx.execute(sql`
      DECLARE ${cursor} NO SCROLL CURSOR FOR
      WITH actual AS MATERIALIZED (SELECT (to_jsonb(r)||${actualJson})::text value
        FROM ${relation} r WHERE ${selection.predicate} LIMIT ${maximum + 1})
      SELECT CASE WHEN sum(octet_length(value)) OVER () <= ${canonicalBytes}
        THEN value ELSE NULL END value FROM actual`);
    try {
      let count = 0;
      for (;;) {
        const actual = await tx.execute<{ value: string | null }>(
          sql`FETCH FORWARD ${sql.raw(String(pageRows))} FROM ${cursor}`
        );
        if (actual.length > pageRows) fail();
        for (const row of actual) {
          count++;
          if (count > rows.length || typeof row.value !== 'string') fail();
          const remaining = expected.get(row.value);
          if (!remaining) fail();
          if (remaining === 1) expected.delete(row.value);
          else expected.set(row.value, remaining - 1);
        }
        if (actual.length < pageRows) break;
      }
      if (count !== rows.length || expected.size) fail();
    } finally {
      await tx.execute(sql`CLOSE ${cursor}`);
    }
  } catch {
    fail();
  } finally {
    finishObservation?.();
  }
}
