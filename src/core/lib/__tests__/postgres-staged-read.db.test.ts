import { createPostgresClient } from '../infra/postgres';
import { readPostgresStagedRows } from '../migration/postgres-staged-read';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';

import type { DrizzleDBOrTx } from '@/server/db';
import * as schema from '@/server/db/schema';

let client: ReturnType<typeof createPostgresClient>;
const table = 'staged_read_fixture_' + randomUUID().replaceAll('-', '');
const relation = sql`${sql.identifier('public')}.${sql.identifier(table)}`;
const db = () => drizzle(client, { schema });
const projection = sql`to_jsonb(r)||jsonb_build_object('n',r.n::text,'j',r.j::text,'stamp',r.stamp::text)`;
const selection = () => ({
  schema: 'public',
  table,
  projection,
  predicate: sql`r.owner_id = ${'selected'}`,
  orderBy: sql`r.ordinal`,
  maximumRows: 1000,
  maximumBytes: 4 * 1024 * 1024,
});
const identity = (row: Record<string, unknown>) => row;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local database required');
  client = createPostgresClient(url.href, { max: 1, onnotice: () => {} });
  await db().execute(
    sql`CREATE TABLE ${relation}(ordinal integer,owner_id text,body text,n numeric,b jsonb,j json,stamp timestamp)`
  );
  await db().execute(sql`INSERT INTO ${relation}
    SELECT i,CASE WHEN i<=620 THEN 'selected' ELSE 'foreign' END,
      repeat('x',2048)||(i%503)::text||chr(65536),
      CASE WHEN i%7=0 THEN NULL ELSE 12345678901234567890.12345678901234567890::numeric END,
      CASE WHEN i%11=0 THEN NULL WHEN i%11=1 THEN 'null'::jsonb ELSE '{"n":1}'::jsonb END,
      CASE WHEN i%13=0 THEN NULL WHEN i%13=1 THEN 'null'::json ELSE '{ "z": 1, "a": 2 }'::json END,
      '2026-11-07 01:02:03.123456'::timestamp FROM generate_series(1,625) i`);
});

afterAll(async () => {
  if (!client) return;
  try {
    await db().execute(sql`DROP TABLE IF EXISTS ${relation}`);
  } finally {
    await client.end({ timeout: 5 });
  }
});

it('matches the complete ordered native result across pages, preserving JSON, SQL null, numeric text and microseconds', async () => {
  await db().transaction(
    async (tx) => {
      const expected = await tx.execute<{ value: Record<string, unknown> }>(
        sql`SELECT ${projection} value FROM ${relation} r WHERE r.owner_id='selected' ORDER BY r.ordinal LIMIT 1001`
      );
      const actual = await readPostgresStagedRows(tx, selection(), identity);
      expect(actual.rows).toEqual(expected.map((row) => row.value));
      expect(actual.rows).toHaveLength(620);
      expect(actual.encodedBytes).toBe(
        Buffer.byteLength(JSON.stringify(actual.rows))
      );
      expect(actual.rows[0]?.n).toBe(
        '12345678901234567890.12345678901234567890'
      );
      expect(actual.rows[0]?.stamp).toBe('2026-11-07 01:02:03.123456');
      const cursors = await tx.execute(
        sql`SELECT name FROM pg_cursors WHERE name LIKE 'indigo_staged_read_%' LIMIT 1001`
      );
      expect(cursors).toHaveLength(0);
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
});

it('refuses overflow and malformed/projector failures, closes the actual cursor and permits a complete retry', async () => {
  await db().transaction(
    async (tx) => {
      const complete = await readPostgresStagedRows(tx, selection(), identity);
      for (const changed of [
        { ...selection(), maximumRows: 619 },
        { ...selection(), maximumBytes: complete.encodedBytes - 1 },
        { ...selection(), projection: sql`'null'::jsonb` },
      ]) {
        await expect(
          readPostgresStagedRows(tx, changed, identity)
        ).rejects.toThrow('Complete bounded');
        expect(
          await tx.execute(
            sql`SELECT name FROM pg_cursors WHERE name LIKE 'indigo_staged_read_%' LIMIT 1001`
          )
        ).toHaveLength(0);
      }
      await expect(
        readPostgresStagedRows(tx, selection(), () => {
          throw new Error('Synthetic projection failure');
        })
      ).rejects.toThrow('Complete bounded');
      expect(
        await tx.execute(
          sql`SELECT name FROM pg_cursors WHERE name LIKE 'indigo_staged_read_%' LIMIT 1001`
        )
      ).toHaveLength(0);
      expect(
        (await readPostgresStagedRows(tx, selection(), identity)).rows
      ).toEqual(complete.rows);
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
});

it('refuses a weaker transaction and never adopts a root client', async () => {
  await expect(
    db().transaction(
      (tx) => readPostgresStagedRows(tx, selection(), identity),
      { isolationLevel: 'read committed', accessMode: 'read only' }
    )
  ).rejects.toThrow('Complete bounded');
  await expect(
    readPostgresStagedRows(
      db() as unknown as DrizzleDBOrTx,
      selection(),
      identity
    )
  ).rejects.toThrow('Complete bounded');
});
