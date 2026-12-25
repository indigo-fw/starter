import { activityActorJoin } from '../lib/activity-actor-join';
import { activityEvents } from '../schema/activity';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { createPostgresClient } from '@/core/lib/infra/postgres';
import { user } from '@/server/db/schema/auth';

const namespace =
  'indigo_test_activity_join_' + randomUUID().replaceAll('-', '');
let client: ReturnType<typeof createPostgresClient>;
beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local database required');
  client = createPostgresClient(url.href, {
    max: 2,
    connect_timeout: 5,
    onnotice: () => {},
  });
  await client.unsafe('CREATE SCHEMA "' + namespace + '"');
  await client.unsafe(
    'CREATE TABLE "' + namespace + '"."user" (LIKE public."user" INCLUDING ALL)'
  );
  await client.unsafe(
    'CREATE TABLE "' +
      namespace +
      '".activity_events (LIKE public.activity_events INCLUDING ALL)'
  );
});
afterAll(async () => {
  if (!client) return;
  try {
    if (!/^indigo_test_activity_join_[a-f0-9]{32}$/.test(namespace))
      throw new Error('Unsafe fixture schema');
    await client.unsafe('DROP SCHEMA IF EXISTS "' + namespace + '" CASCADE');
  } finally {
    await client.end({ timeout: 5 });
  }
});

it('reproduces the original UUID-to-text join failure even for an empty feed', async () => {
  await expect(
    drizzle(client).transaction(async (tx) => {
      await tx.execute(
        sql`SET LOCAL search_path TO ${sql.identifier(namespace)}, public`
      );
      return tx
        .select({ id: activityEvents.id })
        .from(activityEvents)
        .leftJoin(user, eq(activityEvents.actorId, user.id))
        .limit(1);
    })
  ).rejects.toMatchObject({ cause: { code: '42883' } });
});

it('reads matching, missing and system actors without casting unrelated text identities', async () => {
  const actorId = randomUUID(),
    missingActor = randomUUID();
  const matched = randomUUID(),
    missing = randomUUID(),
    system = randomUUID();
  await drizzle(client).transaction(async (tx) => {
    await tx.execute(
      sql`SET LOCAL search_path TO ${sql.identifier(namespace)}, public`
    );
    await tx.insert(user).values([
      {
        id: actorId,
        name: 'Synthetic activity actor',
        email: actorId + '@example.invalid',
      },
      {
        id: 'synthetic-text-only-identity',
        name: 'Unrelated text identity',
        email: 'synthetic-text@example.invalid',
      },
    ]);
    await tx.insert(activityEvents).values([
      { id: matched, actorId, actorType: 'user', action: 'synthetic.created' },
      {
        id: missing,
        actorId: missingActor,
        actorType: 'user',
        action: 'synthetic.deleted_actor',
      },
      {
        id: system,
        actorId: null,
        actorType: 'system',
        action: 'synthetic.system',
      },
    ]);
    const rows = await tx
      .select({ id: activityEvents.id, actorName: user.name })
      .from(activityEvents)
      .leftJoin(user, activityActorJoin)
      .limit(10);
    expect(rows).toHaveLength(3);
    expect(rows.find((row) => row.id === matched)?.actorName).toBe(
      'Synthetic activity actor'
    );
    expect(rows.find((row) => row.id === missing)?.actorName).toBeNull();
    expect(rows.find((row) => row.id === system)?.actorName).toBeNull();
  });
});
