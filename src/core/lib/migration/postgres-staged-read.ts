import { incrementalJsonByteLength } from './incremental-json-byte-length';
import { TRPCError } from '@trpc/server';
import { type SQL, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import type { DrizzleDBOrTx } from '@/server/db';

const identifier = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z_][a-z0-9_]*$/);
const pageRows = 500;
const rawRow = z.record(z.string().min(1).max(128), z.unknown());

export interface PostgresStagedRead {
  schema: string;
  table: string;
  /** Trusted application SQL against alias r, never customer-supplied SQL. */
  predicate: SQL;
  /** Trusted row-to-JSON expression. Defaults to to_jsonb(r). */
  projection?: SQL;
  /** Trusted ordering expression, evaluated inside the one cursor selection. */
  orderBy: SQL;
  maximumRows: number;
  /** Compact JSON array bytes after project(), including separators. */
  maximumBytes: number;
}

function fail(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Complete bounded staged PostgreSQL read required',
  });
}

/** Reads one complete selection in a borrowed consistent UTC transaction. Projects each bounded page before fetching another; never writes rows or grants authority. */
export async function readPostgresStagedRows<
  Value extends Record<string, unknown>,
>(
  tx: DrizzleDBOrTx,
  selection: PostgresStagedRead,
  project: (row: Record<string, unknown>) => Value
): Promise<{ rows: Value[]; encodedBytes: number }> {
  try {
    if ('$client' in tx) fail();
    const schema = identifier.parse(selection.schema);
    const table = identifier.parse(selection.table);
    const maximumRows = z
      .number()
      .int()
      .min(1)
      .max(250000)
      .parse(selection.maximumRows);
    const maximumBytes = z
      .number()
      .int()
      .min(2)
      .max(256 * 1024 * 1024)
      .parse(selection.maximumBytes);
    const [scope] = await tx.execute<{ isolation: string; timezone: string }>(
      sql`SELECT current_setting('transaction_isolation') isolation,current_setting('TimeZone') timezone LIMIT 1`
    );
    if (
      !scope ||
      !['repeatable read', 'serializable'].includes(scope.isolation) ||
      scope.timezone !== 'UTC'
    )
      fail();
    const cursor = sql.identifier(
      'indigo_staged_read_' + randomUUID().replaceAll('-', '')
    );
    await tx.execute(sql`
      DECLARE ${cursor} NO SCROLL CURSOR FOR
      SELECT ${selection.projection ?? sql`to_jsonb(r)`} value
      FROM ${sql.identifier(schema)}.${sql.identifier(table)} r
      WHERE ${selection.predicate} ORDER BY ${selection.orderBy} LIMIT ${maximumRows + 1}`);
    try {
      const rows: Value[] = [];
      let encodedBytes = 2;
      for (;;) {
        const page = await tx.execute<{ value: unknown }>(
          sql`FETCH FORWARD ${sql.raw(String(pageRows))} FROM ${cursor}`
        );
        if (page.length > pageRows) fail();
        for (const record of page) {
          if (rows.length === maximumRows) fail();
          const projected = project(rawRow.parse(record.value));
          if (
            projected === null ||
            typeof projected !== 'object' ||
            Array.isArray(projected)
          )
            fail();
          encodedBytes +=
            incrementalJsonByteLength(projected) + (rows.length ? 1 : 0);
          if (encodedBytes > maximumBytes) fail();
          rows.push(projected);
        }
        if (page.length < pageRows) return { rows, encodedBytes };
      }
    } finally {
      await tx.execute(sql`CLOSE ${cursor}`);
    }
  } catch {
    fail();
  }
}
