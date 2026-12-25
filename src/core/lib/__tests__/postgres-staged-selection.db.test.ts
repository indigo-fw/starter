import { createPostgresClient } from '../infra/postgres';
import {
  type MigrationObservation,
  installMigrationObserver,
} from '../migration/migration-observer';
import { type PostgresCopyRow } from '../migration/postgres-copy';
import { verifyPostgresStagedSelection } from '../migration/postgres-staged-selection';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';

import * as schema from '@/server/db/schema';

let client: ReturnType<typeof createPostgresClient>;
let rows: PostgresCopyRow[];
const table = 'predecessor_fixture_' + randomUUID().replaceAll('-', '');
const relation = sql`${sql.identifier('public')}.${sql.identifier(table)}`;
const db = () => drizzle(client, { schema });
const selection = () => ({
  schema: 'public',
  table,
  predicate: sql`true`,
  maximumRows: 1000,
  rows,
});

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local database required');
  client = createPostgresClient(url.href, { max: 1, onnotice: () => {} });
  await db().execute(
    sql`CREATE TABLE ${relation}(body text,n numeric,b jsonb,j json,stamp timestamp,tz timestamptz)`
  );
  await db()
    .execute(sql`INSERT INTO ${relation} SELECT repeat('x',2048)||(i%503)::text||CASE WHEN (i%503)%2=0 THEN chr(65536) ELSE chr(57344) END,
    CASE WHEN (i%503)%7=0 THEN NULL ELSE 12345678901234567890.12345678901234567890::numeric END,
    CASE WHEN (i%503)%11=0 THEN NULL WHEN (i%503)%11=1 THEN 'null'::jsonb ELSE '{"n":12345678901234567890.12345678901234567890}'::jsonb END,
    CASE WHEN (i%503)%13=0 THEN NULL WHEN (i%503)%13=1 THEN 'null'::json ELSE '{ "z": 1, "a": 2 }'::json END,
    '2026-11-07 01:02:03.123456'::timestamp,
    '2026-11-07 01:02:03.123456+00'::timestamptz FROM generate_series(1,620) i`);
  rows = Array.from(
    await db().execute<PostgresCopyRow>(
      sql`SELECT body,n::text,b::text,j::text,stamp::text,tz::text FROM ${relation} LIMIT 1001`
    )
  );
  expect(rows).toHaveLength(620);
  expect(new Set(rows.map((row) => JSON.stringify(row))).size).toBe(503);
  expect(Buffer.byteLength(JSON.stringify(rows))).toBeGreaterThan(1024 * 1024);
});
afterAll(async () => {
  if (!client) return;
  try {
    await db().execute(sql`DROP TABLE IF EXISTS ${relation}`);
  } finally {
    await client.end({ timeout: 5 });
  }
});

it('compares paged native Unicode, numeric, JSON and microsecond values exactly in a borrowed read-only transaction', async () => {
  await db().transaction(
    async (tx) => {
      await verifyPostgresStagedSelection(tx, {
        ...selection(),
        rows: [...rows].reverse(),
      });
      await verifyPostgresStagedSelection(tx, selection());
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
});

it('refuses complete-multiset and native-codec drift, closes its cursors and permits exact replay', async () => {
  const first = rows[0],
    second = rows[1];
  if (!first || !second) throw new Error('Complete fixture required');
  const mutations = [
    rows.slice(1),
    [...rows, first],
    rows.map((row, index) => (index === 0 ? second : row)),
    rows.map((row, index) =>
      index === 0 ? { ...row, j: '{"z":1,"a":2}' } : row
    ),
    rows.map((row, index) =>
      index === 0
        ? { ...row, b: '{"n":12345678901234567890.12345678901234567891}' }
        : row
    ),
    rows.map((row, index) =>
      index === 0 ? { ...row, stamp: '2026-11-07 01:02:03.123457' } : row
    ),
  ];
  await db().transaction(
    async (tx) => {
      for (const changed of mutations) {
        await expect(
          verifyPostgresStagedSelection(tx, { ...selection(), rows: changed })
        ).rejects.toThrow('Exact staged');
        const cursors = await tx.execute(
          sql`SELECT name FROM pg_cursors WHERE name LIKE 'indigo_predecessor_%' LIMIT 1001`
        );
        expect(cursors).toHaveLength(0);
      }
      await verifyPostgresStagedSelection(tx, selection());
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
});

it('refuses a weaker transaction without opening a cursor', async () => {
  await expect(
    db().transaction((tx) => verifyPostgresStagedSelection(tx, selection()), {
      isolationLevel: 'read committed',
      accessMode: 'read only',
    })
  ).rejects.toThrow('Exact staged');
});

it('keeps native comparison outcomes and cursor cleanup when an installed stage receiver throws', async () => {
  const events: Readonly<MigrationObservation>[] = [];
  const dispose = installMigrationObserver((event) => {
    events.push(event);
    throw new Error('Synthetic observer failure');
  });
  try {
    await db().transaction(
      async (tx) => {
        await verifyPostgresStagedSelection(tx, selection());
        await expect(
          verifyPostgresStagedSelection(tx, {
            ...selection(),
            rows: rows.map((row, index) =>
              index === 0 ? { ...row, body: 'changed' } : row
            ),
          })
        ).rejects.toThrow('Exact staged');
        expect(
          await tx.execute(
            sql`SELECT name FROM pg_cursors WHERE name LIKE 'indigo_predecessor_%' LIMIT 1001`
          )
        ).toHaveLength(0);
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' }
    );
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
