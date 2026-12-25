import type { PostgresCopyRow } from './postgres-copy';
import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

import type { DrizzleDBOrTx } from '@/server/db';

const name = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z_][a-z0-9_]*$/);
function fail(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Bounded borrowed-transaction staged write required',
  });
}
/** Exact insert or update, never an upsert. Caller owns authenticated predecessor, locks, ownership and atomic graph/receipt. */
export async function writePostgresStagedRows(
  tx: DrizzleDBOrTx,
  input: {
    schema: string;
    table: string;
    key: string;
    action: 'insert' | 'update';
    rows: readonly PostgresCopyRow[];
  }
) {
  if ('$client' in tx) fail();
  const schema = name.parse(input.schema),
    table = name.parse(input.table),
    key = name.parse(input.key);
  z.enum(['insert', 'update']).parse(input.action);
  const rows = z
    .array(
      z.record(
        name,
        z
          .string()
          .max(2 * 1024 * 1024)
          .nullable()
      )
    )
    .min(1)
    .max(500)
    .parse(input.rows);
  const columns = Object.keys(rows[0] ?? {}),
    encoded = JSON.stringify(rows);
  if (
    !columns.includes(key) ||
    columns.length > 256 ||
    (input.action === 'update' && columns.length === 1) ||
    Buffer.byteLength(encoded) > 128 * 1024 * 1024
  )
    fail();
  const ids = rows.map((row) => z.string().uuid().parse(row[key]));
  if (
    new Set(ids).size !== ids.length ||
    rows.some(
      (row) =>
        Object.keys(row).length !== columns.length ||
        columns.some((column) => !Object.hasOwn(row, column))
    )
  )
    fail();
  const [mode] = await tx.execute<{
    isolation: string;
    readonly: string;
    timezone: string;
    replication: string;
  }>(
    sql`SELECT current_setting('transaction_isolation') isolation,current_setting('transaction_read_only') readonly,current_setting('TimeZone') timezone,current_setting('session_replication_role') replication LIMIT 1`
  );
  if (
    !mode ||
    !['repeatable read', 'serializable'].includes(mode.isolation) ||
    mode.readonly !== 'off' ||
    mode.timezone !== 'UTC' ||
    mode.replication !== 'origin'
  )
    fail();
  const actual = await tx.execute<{
    column_name: string;
    data_type: string;
  }>(sql`
    SELECT column_name,data_type FROM information_schema.columns WHERE table_schema=${schema} AND table_name=${table} ORDER BY ordinal_position LIMIT 257`);
  if (
    !actual.length ||
    actual.length > 256 ||
    columns.some((column) => !actual.some((row) => row.column_name === column))
  )
    fail();
  const relation = sql`${sql.identifier(schema)}.${sql.identifier(table)}`;
  const [primary] = await tx.execute<{ present: boolean }>(
    sql`SELECT EXISTS(SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1] WHERE c.conrelid=${schema + '.' + table}::regclass AND c.contype='p' AND array_length(c.conkey,1)=1 AND a.attname=${key}) present LIMIT 1`
  );
  if (!primary?.present) fail();
  const projection = sql.join(
    columns.map((column) => {
      const type = actual.find((row) => row.column_name === column)?.data_type;
      return type === 'json' || type === 'jsonb'
        ? sql`(raw.value->>${column})::${sql.raw(type)} AS ${sql.identifier(column)}`
        : sql`(jsonb_populate_record(NULL::${relation},raw.value)).${sql.identifier(column)} AS ${sql.identifier(column)}`;
    }),
    sql`,`
  );
  const data = sql`WITH raw AS(SELECT value FROM jsonb_array_elements(${encoded}::jsonb)),data AS(SELECT ${projection} FROM raw)`;
  const selected = sql.join(
    columns.map((column) => sql`${sql.identifier(column)}`),
    sql`,`
  );
  const written =
    input.action === 'insert'
      ? await tx.execute<{ id: string }>(
          sql`${data} INSERT INTO ${relation}(${selected}) SELECT ${selected} FROM data RETURNING ${sql.identifier(key)}::text id`
        )
      : await tx.execute<{ id: string }>(
          sql`${data} UPDATE ${relation} r SET ${sql.join(
            columns
              .filter((column) => column !== key)
              .map(
                (column) =>
                  sql`${sql.identifier(column)}=d.${sql.identifier(column)}`
              ),
            sql`,`
          )} FROM data d WHERE r.${sql.identifier(key)}=d.${sql.identifier(key)} RETURNING r.${sql.identifier(key)}::text id`
        );
  if (
    written.length !== ids.length ||
    new Set(written.map((row) => row.id)).size !== ids.length ||
    written.some((row) => !ids.includes(row.id))
  )
    fail();
  return { written: written.length };
}
