import { createPostgresClient } from '../infra/postgres';
import { pgSchema, text, timestamp } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, it } from 'vitest';

const schema = 'utc_session_test_' + crypto.randomUUID().replaceAll('-', '');
let url: string, admin: ReturnType<typeof createPostgresClient>;
beforeAll(async () => {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('Disposable database required');
  const parsed = new URL(raw);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(parsed.pathname)
  )
    throw new Error('Disposable local database required');
  for (const key of [...parsed.searchParams.keys()])
    if (['timezone', 'options'].includes(key.toLowerCase()))
      parsed.searchParams.delete(key);
  url = parsed.toString();
  admin = createPostgresClient(url, { max: 1, onnotice: () => {} });
  await admin.unsafe('CREATE SCHEMA "' + schema + '"');
  await admin.unsafe(
    'CREATE TABLE "' +
      schema +
      '".events(id text PRIMARY KEY,created_at timestamp NOT NULL DEFAULT now())'
  );
});
afterAll(async () => {
  if (admin) {
    if (/^utc_session_test_[0-9a-f]{32}$/.test(schema))
      await admin.unsafe('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
it('overrides non-UTC session, URL and startup-option defaults while retaining schema settings', async () => {
  const conflicting = new URL(url);
  conflicting.searchParams.set('timezone', 'Europe/Budapest');
  conflicting.searchParams.set('options', '-c TimeZone=Pacific/Honolulu');
  const raw = postgres(url, {
    max: 1,
    onnotice: () => {},
    connection: { TimeZone: 'Pacific/Honolulu' },
  });
  const fixed = createPostgresClient(conflicting.toString(), {
    max: 1,
    onnotice: () => {},
    connection: {
      timezone: 'Europe/Budapest',
      TimeZone: 'Asia/Tokyo',
      search_path: schema,
    },
  });
  try {
    const [control] =
      await raw`SELECT current_setting('TimeZone') AS zone LIMIT 1`;
    expect(control?.zone).toBe('Pacific/Honolulu');
    const [result] =
      await fixed`SELECT current_setting('TimeZone') AS zone,current_schema() AS namespace,localtimestamp=(now() AT TIME ZONE 'UTC') AS utc_clock LIMIT 1`;
    expect(result).toMatchObject({
      zone: 'UTC',
      namespace: schema,
      utc_clock: true,
    });
  } finally {
    await raw.end();
    await fixed.end();
  }
});
it('initializes two physical pooled sessions independently', async () => {
  const pool = createPostgresClient(url, {
    max: 2,
    onnotice: () => {},
    connection: { TimeZone: 'Europe/Budapest', search_path: schema },
  });
  const first = await pool.reserve();
  try {
    const second = await pool.reserve();
    try {
      const [a] =
        await first`SELECT pg_backend_pid() AS pid,current_setting('TimeZone') AS zone LIMIT 1`;
      const [b] =
        await second`SELECT pg_backend_pid() AS pid,current_setting('TimeZone') AS zone LIMIT 1`;
      expect(a?.pid).not.toBe(b?.pid);
      expect(a?.zone).toBe('UTC');
      expect(b?.zone).toBe('UTC');
    } finally {
      second.release();
    }
  } finally {
    first.release();
    await pool.end();
  }
});
it('writes UTC defaults and preserves historical timestamp bytes without a conversion', async () => {
  const fixed = createPostgresClient(url, {
    max: 1,
    onnotice: () => {},
    connection: { search_path: schema },
  });
  const control = postgres(url, {
    max: 1,
    onnotice: () => {},
    connection: { TimeZone: 'Europe/Budapest', search_path: schema },
  });
  try {
    const [row] = await fixed<
      { created_at: Date; epoch_seconds: number }[]
    >`INSERT INTO events(id) VALUES ('default') RETURNING created_at,extract(epoch from now())::double precision AS epoch_seconds`;
    expect(row?.created_at).toBeInstanceOf(Date);
    if (!row) throw new Error('Synthetic UTC row missing');
    expect(
      Math.abs(row.created_at.getTime() / 1000 - row.epoch_seconds)
    ).toBeLessThan(0.005);
    await control`INSERT INTO events(id,created_at) VALUES ('legacy','2020-10-25 02:30:00'::timestamp)`;
    const [before] =
      await control`SELECT created_at::text AS value FROM events WHERE id='legacy' LIMIT 1`;
    const [after] =
      await fixed`SELECT created_at::text AS value FROM events WHERE id='legacy' LIMIT 1`;
    expect(before?.value).toBe('2020-10-25 02:30:00');
    expect(after?.value).toBe(before?.value);
  } finally {
    await fixed.end();
    await control.end();
  }
});
it('uses UTC for absolute instants across daylight-saving boundaries', async () => {
  const fixed = createPostgresClient(url, { max: 1, onnotice: () => {} });
  try {
    for (const value of [
      '2026-03-29T00:30:00Z',
      '2026-03-29T01:30:00Z',
      '2026-10-25T00:30:00Z',
      '2026-10-25T01:30:00Z',
    ]) {
      const [row] =
        await fixed`SELECT ${value}::timestamptz::timestamp::text AS value LIMIT 1`;
      expect(row?.value).toBe(value.replace('T', ' ').replace('Z', ''));
    }
  } finally {
    await fixed.end();
  }
});
it('does not fall back to another database after a connection failure', async () => {
  const absent = new URL(url);
  absent.pathname =
    '/indigo_test_missing_' + crypto.randomUUID().replaceAll('-', '');
  const failed = createPostgresClient(absent.toString(), {
    max: 1,
    connect_timeout: 2,
    onnotice: () => {},
  });
  try {
    await expect(failed`SELECT 1`).rejects.toMatchObject({ code: '3D000' });
  } finally {
    await failed.end();
  }
});

it('keeps explicit custom timestamp codecs and native zoned timestamps working', async () => {
  const native = createPostgresClient(url, { max: 1, onnotice: () => {} });
  const custom = createPostgresClient(url, {
    max: 1,
    onnotice: () => {},
    types: {
      preciseTimestamp: {
        to: 1114,
        from: [1114],
        serialize: (value: unknown) => String(value),
        parse: (value: string) => value,
      },
    },
  });
  try {
    const [raw] = await custom<
      { value: string }[]
    >`SELECT '2026-10-22 06:34:00.123456'::timestamp AS value LIMIT 1`;
    expect(raw?.value).toBe('2026-10-22 06:34:00.123456');
    const [zoned] = await native<
      { value: Date }[]
    >`SELECT '2026-10-22 08:34:00+02'::timestamptz AS value LIMIT 1`;
    expect(zoned?.value.toISOString()).toBe('2026-10-22T06:34:00.000Z');
  } finally {
    await native.end();
    await custom.end();
  }
});

it('preserves raw Date/string writes and Drizzle mapping under the same UTC contract', async () => {
  const raw = createPostgresClient(url, {
    max: 1,
    onnotice: () => {},
    connection: { search_path: schema },
  });
  const mappedClient = createPostgresClient(url, {
    max: 1,
    onnotice: () => {},
  });
  try {
    const stamp = '2026-10-22T06:34:00.123Z';
    const [date] = await raw<
      { value: Date }[]
    >`INSERT INTO events(id,created_at) VALUES ('date-write',${new Date(stamp)}) RETURNING created_at AS value`;
    expect(date?.value.toISOString()).toBe(stamp);
    await raw`INSERT INTO events(id,created_at) VALUES ('string-write',${'2026-10-22 06:34:00.123456'})`;
    const [precise] =
      await raw`SELECT created_at::text AS value FROM events WHERE id='string-write' LIMIT 1`;
    expect(precise?.value).toBe('2026-10-22 06:34:00.123456');
    const events = pgSchema(schema).table('events', {
      id: text('id').primaryKey(),
      createdAt: timestamp('created_at').notNull().defaultNow(),
    });
    const mapped = drizzle(mappedClient, { schema: { events } });
    const [row] = await mapped
      .insert(events)
      .values({ id: 'mapped-write' })
      .returning();
    expect(row?.createdAt).toBeInstanceOf(Date);
    const [clock] = await raw<
      { epoch: number }[]
    >`SELECT extract(epoch from created_at)::double precision AS epoch FROM events WHERE id='mapped-write' LIMIT 1`;
    if (!row || !clock) throw new Error('Synthetic mapped timestamp missing');
    expect(Math.abs(row.createdAt.getTime() / 1000 - clock.epoch)).toBeLessThan(
      0.005
    );
  } finally {
    await raw.end();
    await mappedClient.end();
  }
});
