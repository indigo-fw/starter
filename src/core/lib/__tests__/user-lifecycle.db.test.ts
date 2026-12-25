import {
  initializeImportedUserLifecycle,
  nativeUserLifecycleFields,
  readUserLifecycle,
  registerGuestUser,
  registerImportedGuestUser,
} from '../auth/user-lifecycle';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import {
  blockUserWrites,
  withUserErasureWrite,
} from '@/core/lib/analytics/user-write-fence';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import type { DrizzleDB } from '@/server/db';
import * as schema from '@/server/db/schema';
import { user } from '@/server/db/schema/auth';

vi.mock('@/server/db', () => ({
  get db() {
    throw new Error('Unexpected root connection');
  },
}));
let client: ReturnType<typeof createPostgresClient>, database: DrizzleDB;
beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local database required');
  client = createPostgresClient(url.toString(), { max: 4, onnotice: () => {} });
  database = drizzle(client, { schema });
});
afterAll(async () => {
  await client?.end({ timeout: 5 });
});
async function fixture(kind: 'guest' | 'registered' | 'unknown' = 'guest') {
  const id = crypto.randomUUID();
  await database.insert(user).values({
    id,
    name: 'Synthetic',
    email: id + '@example.invalid',
    ...(kind === 'unknown' ? {} : nativeUserLifecycleFields(kind === 'guest')),
  });
  return id;
}
const read = (id: string) =>
  database.transaction((tx) => readUserLifecycle(tx, id));

const historical = Date.parse('2026-01-01T12:00:00.123Z');
async function importedGuest() {
  const id = await fixture('unknown');
  await database.transaction((tx) =>
    initializeImportedUserLifecycle(tx, {
      userId: id,
      anonymous: true,
      registeredAt: null,
      registrationId: null,
    })
  );
  return id;
}
it('preserves the actual historical imported registration while committing credentials on the same client', async () => {
  const id = await importedGuest(),
    event = {
      userId: id,
      registrationId: crypto.randomUUID(),
      registeredAt: historical,
    };
  const write = vi.fn(
    async (tx: Parameters<typeof registerImportedGuestUser>[0]) => {
      await tx.insert(schema.account).values({
        id: crypto.randomUUID(),
        userId: id,
        providerId: 'credential',
        accountId: id,
        password: 'synthetic-hash-never-used',
      });
    }
  );
  const first = await database.transaction((tx) =>
    registerImportedGuestUser(tx, event, write)
  );
  expect(first).toEqual({ ...event, origin: 'imported', anonymous: false });
  expect(
    await database.transaction((tx) =>
      registerImportedGuestUser(tx, event, write)
    )
  ).toEqual(first);
  expect(write).toHaveBeenCalledOnce();
  expect(
    (
      await database.execute<{ total: number }>(
        sql`SELECT count(*)::integer total FROM account WHERE user_id=${id}`
      )
    )[0]?.total
  ).toBe(1);
});
it('rolls back imported credentials and historical registration on a late callback failure', async () => {
  const id = await importedGuest(),
    event = {
      userId: id,
      registrationId: crypto.randomUUID(),
      registeredAt: historical,
    };
  await expect(
    database.transaction((tx) =>
      registerImportedGuestUser(tx, event, async (borrowed) => {
        expect(borrowed).toBe(tx);
        await borrowed.insert(schema.account).values({
          id: crypto.randomUUID(),
          userId: id,
          providerId: 'credential',
          accountId: id,
          password: 'synthetic-hash-never-used',
        });
        throw new Error('Synthetic late credential failure');
      })
    )
  ).rejects.toThrow('late credential failure');
  expect(await read(id)).toMatchObject({
    origin: 'imported',
    anonymous: true,
    registeredAt: null,
    registrationId: null,
  });
  expect(
    (
      await database.execute<{ total: number }>(
        sql`SELECT count(*)::integer total FROM account WHERE user_id=${id}`
      )
    )[0]?.total
  ).toBe(0);
});
it('serializes concurrent historical conversion without duplicate credential writes', async () => {
  const id = await importedGuest(),
    event = {
      userId: id,
      registrationId: crypto.randomUUID(),
      registeredAt: historical,
    },
    write = vi.fn(async () => {});
  const replies = await Promise.all(
    Array.from({ length: 4 }, () =>
      database.transaction((tx) => registerImportedGuestUser(tx, event, write))
    )
  );
  expect(write).toHaveBeenCalledOnce();
  expect(
    replies.every(
      (value) =>
        value.registrationId === event.registrationId &&
        value.registeredAt === historical
    )
  ).toBe(true);
});
it.each(['guest', 'registered', 'unknown'] as const)(
  'refuses a %s native or unknown account without invoking historical credential persistence',
  async (kind) => {
    const id = await fixture(kind),
      write = vi.fn(async () => {});
    await expect(
      database.transaction((tx) =>
        registerImportedGuestUser(
          tx,
          {
            userId: id,
            registrationId: crypto.randomUUID(),
            registeredAt: historical,
          },
          write
        )
      )
    ).rejects.toThrow('reconciliation');
    expect(write).not.toHaveBeenCalled();
  }
);
it.each(['event', 'timestamp'] as const)(
  'refuses changed imported %s evidence after the first registration',
  async (kind) => {
    const id = await importedGuest(),
      event = {
        userId: id,
        registrationId: crypto.randomUUID(),
        registeredAt: historical,
      },
      write = vi.fn(async () => {});
    await database.transaction((tx) =>
      registerImportedGuestUser(tx, event, write)
    );
    const changed = {
      ...event,
      ...(kind === 'event'
        ? { registrationId: crypto.randomUUID() }
        : { registeredAt: historical + 1 }),
    };
    await expect(
      database.transaction((tx) =>
        registerImportedGuestUser(tx, changed, write)
      )
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(write).toHaveBeenCalledOnce();
    expect(await read(id)).toMatchObject(event);
  }
);
it('refuses future historical timestamps before invoking credential persistence', async () => {
  const id = await importedGuest(),
    write = vi.fn(async () => {});
  await expect(
    database.transaction((tx) =>
      registerImportedGuestUser(
        tx,
        {
          userId: id,
          registrationId: crypto.randomUUID(),
          registeredAt: Date.now() + 60000,
        },
        write
      )
    )
  ).rejects.toThrow('reconciliation');
  expect(write).not.toHaveBeenCalled();
  expect(await read(id)).toMatchObject({ anonymous: true, registeredAt: null });
});
it.each(['ban', 'fence'] as const)(
  'refuses historical conversion under a current %s',
  async (kind) => {
    const id = await importedGuest(),
      write = vi.fn(async () => {});
    if (kind === 'ban')
      await database.update(user).set({ banned: true }).where(eq(user.id, id));
    else await blockUserWrites(database, id);
    await expect(
      database.transaction((tx) =>
        registerImportedGuestUser(
          tx,
          {
            userId: id,
            registrationId: crypto.randomUUID(),
            registeredAt: historical,
          },
          write
        )
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(write).not.toHaveBeenCalled();
  }
);

it('does not infer lifecycle from a historical creation date, email or OAuth link', async () => {
  const id = await fixture('unknown');
  await expect(read(id)).rejects.toThrow('reconciliation');
  await expect(
    database
      .update(user)
      .set(nativeUserLifecycleFields())
      .where(eq(user.id, id))
  ).rejects.toMatchObject({
    cause: {
      code: '23514',
      message: expect.stringContaining('requires verified import'),
    },
  });
});
it('preserves one registration event across exact and competing conversion retries', async () => {
  const id = await fixture(),
    registrationId = crypto.randomUUID(),
    write = vi.fn(async () => {});
  const replies = await Promise.all(
    Array.from({ length: 4 }, () =>
      database.transaction((tx) =>
        registerGuestUser(tx, { userId: id, registrationId }, write)
      )
    )
  );
  expect(write).toHaveBeenCalledTimes(1);
  expect(
    replies.every(
      (r) =>
        r.registrationId === registrationId &&
        r.registeredAt === replies[0]?.registeredAt &&
        !r.anonymous
    )
  ).toBe(true);
  await expect(
    database.transaction((tx) =>
      registerGuestUser(
        tx,
        { userId: id, registrationId: crypto.randomUUID() },
        write
      )
    )
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(write).toHaveBeenCalledTimes(1);
});
it('rolls credentials and the event back together on failure', async () => {
  const id = await fixture(),
    email = 'changed-' + id + '@example.invalid';
  await expect(
    database.transaction((tx) =>
      registerGuestUser(
        tx,
        { userId: id, registrationId: crypto.randomUUID() },
        async (borrowed) => {
          await borrowed.update(user).set({ email }).where(eq(user.id, id));
          throw new Error('Synthetic credential failure');
        }
      )
    )
  ).rejects.toThrow('Synthetic credential failure');
  expect(await read(id)).toMatchObject({
    anonymous: true,
    registeredAt: null,
    registrationId: null,
  });
  const [row] = await database
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, id))
    .limit(1);
  expect(row?.email).toBe(id + '@example.invalid');
});
it('commits actual credential writes in the caller transaction and never changes customer identity', async () => {
  const id = await fixture(),
    registrationId = crypto.randomUUID();
  const converted = await database.transaction((tx) =>
    registerGuestUser(tx, { userId: id, registrationId }, async (borrowed) => {
      expect(borrowed).toBe(tx);
      await borrowed.insert(schema.account).values({
        id: crypto.randomUUID(),
        userId: id,
        providerId: 'credential',
        accountId: id,
        password: 'synthetic-hash-never-used',
      });
      await borrowed
        .update(user)
        .set({ email: 'registered-' + id + '@example.invalid' })
        .where(eq(user.id, id));
    })
  );
  expect(converted).toMatchObject({
    userId: id,
    anonymous: false,
    registrationId,
  });
  const [count] = await database.execute<{ total: number }>(
    sql`SELECT count(*)::int AS total FROM account WHERE user_id=${id}`
  );
  expect(count?.total).toBe(1);
});
it('prevents resetting an event through ordinary updates or OAuth/email changes', async () => {
  const id = await fixture('registered'),
    before = await read(id);
  await database
    .update(user)
    .set({ email: 'other-' + id + '@example.invalid', name: 'Renamed' })
    .where(eq(user.id, id));
  expect(await read(id)).toEqual(before);
  await expect(
    database
      .update(user)
      .set({ registeredAt: new Date(), registrationId: crypto.randomUUID() })
      .where(eq(user.id, id))
  ).rejects.toMatchObject({
    cause: { code: '23514', message: expect.stringContaining('immutable') },
  });
  await expect(
    database
      .update(user)
      .set({ isAnonymous: true, registeredAt: null, registrationId: null })
      .where(eq(user.id, id))
  ).rejects.toMatchObject({
    cause: { code: '23514', message: expect.stringContaining('immutable') },
  });
});
it('retains explicit imported null registration, exact import replay and later guest conversion', async () => {
  const id = await fixture('unknown');
  const evidence = {
    userId: id,
    anonymous: false,
    registeredAt: null,
    registrationId: null,
  };
  const first = await database.transaction((tx) =>
    initializeImportedUserLifecycle(tx, evidence)
  );
  expect(first).toMatchObject({
    origin: 'imported',
    registeredAt: null,
    anonymous: false,
  });
  expect(
    await database.transaction((tx) =>
      initializeImportedUserLifecycle(tx, evidence)
    )
  ).toEqual(first);
  await expect(
    database.transaction((tx) =>
      initializeImportedUserLifecycle(tx, { ...evidence, anonymous: true })
    )
  ).rejects.toMatchObject({ code: 'CONFLICT' });
});
it('refuses banned/fenced conversion and permits lifecycle removal only inside the real erasure scope', async () => {
  const id = await fixture('registered');
  await expect(
    database
      .update(user)
      .set({
        identityOrigin: null,
        isAnonymous: null,
        registeredAt: null,
        registrationId: null,
      })
      .where(eq(user.id, id))
  ).rejects.toMatchObject({
    cause: { code: '23514', message: expect.stringContaining('immutable') },
  });
  await blockUserWrites(database, id);
  await expect(read(id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(
    database.transaction((tx) =>
      registerGuestUser(
        tx,
        { userId: id, registrationId: crypto.randomUUID() },
        async () => {}
      )
    )
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await withUserErasureWrite(database, id, (tx) =>
    tx
      .update(user)
      .set({
        identityOrigin: null,
        isAnonymous: null,
        registeredAt: null,
        registrationId: null,
      })
      .where(eq(user.id, id))
  );
  const banned = await fixture();
  await database.update(user).set({ banned: true }).where(eq(user.id, banned));
  await expect(read(banned)).rejects.toMatchObject({ code: 'FORBIDDEN' });
});
