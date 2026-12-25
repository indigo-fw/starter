import { blockUserWrites } from '../analytics/user-write-fence';
import { TRPCError } from '@trpc/server';
import { eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import {
  OwnedPrivateBlobStore,
  type PrivateBlobPublicationGuard,
  createGuardedPrivateBlobStore,
} from '@/core/storage/owned-private-filesystem';
import { FilesystemPrivateBlobStore } from '@/core/storage/private-filesystem';
import { releaseOwnedPrivateBlobClaims } from '@/core/storage/release-private-claims';
import * as schema from '@/server/db/schema';
import { privateBlobClaims } from '@/server/db/schema/private-blob-claims';

const owners: string[] = [];
let client: ReturnType<typeof postgres>;
let db: ReturnType<typeof drizzle<typeof schema>>;
let root: string;
const bytes = Buffer.from('Synthetic private content');
const key = createHash('sha256').update(bytes).digest('hex');
function owner() {
  const id = crypto.randomUUID();
  owners.push(id);
  return id;
}
function claims(userId: string) {
  return db
    .select()
    .from(privateBlobClaims)
    .where(eq(privateBlobClaims.userId, userId))
    .limit(100);
}
beforeAll(async () => {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('Test DB required');
  const url = new URL(raw);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local DB required');
  client = postgres(raw, { max: 5 });
  db = drizzle(client, { schema });
  root = await mkdtemp(path.join(tmpdir(), 'indigo-owned-blob-'));
});
afterAll(async () => {
  await db
    .delete(privateBlobClaims)
    .where(inArray(privateBlobClaims.userId, owners));
  await db
    .delete(schema.userWriteFences)
    .where(inArray(schema.userWriteFences.userId, owners));
  await client.end();
  // Only this test's freshly created private temp directory.
  if (
    path.dirname(root) !== path.resolve(tmpdir()) ||
    !path.basename(root).startsWith('indigo-owned-blob-')
  )
    throw new Error('Unexpected test directory');
  await rm(root, { recursive: true, force: true });
});
it('retains independent claims for identical bytes and deduplicates repeated publication', async () => {
  const a = owner(),
    b = owner(),
    disk = new FilesystemPrivateBlobStore(root);
  const first = new OwnedPrivateBlobStore(
    db,
    { userId: a, scope: 'core-chat' },
    disk
  );
  const second = new OwnedPrivateBlobStore(
    db,
    { userId: b, scope: 'core-chat' },
    disk
  );
  await Promise.all([first.put(bytes), first.put(bytes), second.put(bytes)]);
  expect(await claims(a)).toHaveLength(1);
  expect(await claims(b)).toHaveLength(1);
  expect(await disk.stat(key)).toEqual({ key, size: bytes.length });
});
it('commits the cleanup claim before a failed filesystem publication', async () => {
  const id = owner(),
    disk = new FilesystemPrivateBlobStore(root);
  vi.spyOn(disk, 'put').mockImplementationOnce(async () => {
    expect(await claims(id)).toMatchObject([{ key, scope: 'core-chat' }]);
    throw new Error('Synthetic publication failure');
  });
  const store = new OwnedPrivateBlobStore(
    db,
    { userId: id, scope: 'core-chat' },
    disk
  );
  await expect(store.put(bytes)).rejects.toThrow(
    'Synthetic publication failure'
  );
  expect(await claims(id)).toHaveLength(1);
});
it('retains the claim when disk succeeds but its acknowledgement is lost', async () => {
  const id = owner(),
    disk = new FilesystemPrivateBlobStore(root),
    put = disk.put.bind(disk);
  vi.spyOn(disk, 'put').mockImplementationOnce(async (value) => {
    await put(value);
    throw new Error('Lost publication acknowledgement');
  });
  const store = new OwnedPrivateBlobStore(
    db,
    { userId: id, scope: 'core-chat' },
    disk
  );
  await expect(store.put(bytes)).rejects.toThrow(
    'Lost publication acknowledgement'
  );
  expect(await claims(id)).toHaveLength(1);
  await expect(store.put(bytes)).resolves.toEqual({ key, size: bytes.length });
  expect(await claims(id)).toHaveLength(1);
});
it('rejects new and resumed publication after erasure without touching disk', async () => {
  const id = owner(),
    disk = new FilesystemPrivateBlobStore(root);
  const put = vi.spyOn(disk, 'put'),
    stat = vi.spyOn(disk, 'stat');
  const store = new OwnedPrivateBlobStore(
    db,
    { userId: id, scope: 'core-chat' },
    disk
  );
  await blockUserWrites(db, id);
  await expect(store.put(bytes)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  await expect(store.stat(key)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  expect(put).not.toHaveBeenCalled();
  expect(stat).not.toHaveBeenCalled();
  expect(await claims(id)).toHaveLength(0);
});
it('makes account erasure wait for an in-flight disk publication', async () => {
  const id = owner(),
    disk = new FilesystemPrivateBlobStore(root),
    put = disk.put.bind(disk);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  vi.spyOn(disk, 'put').mockImplementationOnce(async (value) => {
    entered.resolve();
    await release.promise;
    return put(value);
  });
  const store = new OwnedPrivateBlobStore(
    db,
    { userId: id, scope: 'core-chat' },
    disk
  );
  const writing = store.put(bytes);
  await entered.promise;
  let blocked = false;
  const blocking = blockUserWrites(db, id).then(() => {
    blocked = true;
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(blocked).toBe(false);
  } finally {
    release.resolve();
    await writing;
    await blocking;
  }
  expect(blocked).toBe(true);
  await expect(store.put(bytes)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  expect(await claims(id)).toHaveLength(1);
});
it('adopts a pre-tracking journal but refuses uncoordinated disposal', async () => {
  const id = owner(),
    disk = new FilesystemPrivateBlobStore(root);
  await disk.put(bytes);
  const store = new OwnedPrivateBlobStore(
    db,
    { userId: id, scope: 'core-chat' },
    disk
  );
  await expect(store.stat(key)).resolves.toEqual({ key, size: bytes.length });
  expect(await claims(id)).toHaveLength(1);
  await expect(store.delete(key)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  expect(await disk.stat(key)).toEqual({ key, size: bytes.length });
});
it('does not reserve invalid input and snapshots the caller buffer', async () => {
  const id = owner(),
    disk = new FilesystemPrivateBlobStore(root);
  const store = new OwnedPrivateBlobStore(
    db,
    { userId: id, scope: 'core-chat' },
    disk
  );
  await expect(store.put(Buffer.alloc(0))).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
  expect(await claims(id)).toHaveLength(0);
  const input = Buffer.from(bytes),
    writing = store.put(input);
  input.fill(0);
  await expect(writing).resolves.toEqual({ key, size: bytes.length });
});

async function publication() {
  const id = owner(),
    disk = new FilesystemPrivateBlobStore(root);
  const content = Buffer.from('Synthetic cleanup ' + id);
  const store = new OwnedPrivateBlobStore(
    db,
    { userId: id, scope: 'core-chat' },
    disk
  );
  const saved = await store.put(content);
  return { id, disk, store, content, key: saved.key };
}
const noReferences = async () => ({ owner: false, retained: false });
it('requires a committed fence before releasing private claims', async () => {
  const f = await publication();
  await expect(
    releaseOwnedPrivateBlobClaims({
      db,
      userId: f.id,
      scope: 'core-chat',
      store: f.disk,
      references: noReferences,
    })
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(await claims(f.id)).toHaveLength(1);
  await expect(f.disk.stat(f.key)).resolves.toMatchObject({ key: f.key });
});
it('deletes an orphan, acknowledges its claim and makes retries inert', async () => {
  const f = await publication();
  await blockUserWrites(db, f.id);
  const remove = vi.spyOn(f.disk, 'deleteIfExists');
  const input = {
    db,
    userId: f.id,
    scope: 'core-chat',
    store: f.disk,
    references: noReferences,
  };
  expect(await releaseOwnedPrivateBlobClaims(input)).toEqual({
    deleted: 1,
    retained: 0,
    pending: 0,
  });
  expect(await claims(f.id)).toHaveLength(0);
  await expect(f.disk.stat(f.key)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(await releaseOwnedPrivateBlobClaims(input)).toEqual({
    deleted: 0,
    retained: 0,
    pending: 0,
  });
  expect(remove).toHaveBeenCalledTimes(1);
});
it('retains evidence on a failed delete and retries after lost acknowledgement', async () => {
  const f = await publication();
  await blockUserWrites(db, f.id);
  const original = f.disk.deleteIfExists.bind(f.disk);
  const remove = vi
    .spyOn(f.disk, 'deleteIfExists')
    .mockRejectedValueOnce(new Error('Synthetic disk unavailable'));
  const input = {
    db,
    userId: f.id,
    scope: 'core-chat',
    store: f.disk,
    references: noReferences,
  };
  await expect(releaseOwnedPrivateBlobClaims(input)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  expect(await claims(f.id)).toHaveLength(1);
  await expect(f.disk.stat(f.key)).resolves.toMatchObject({ key: f.key });
  remove.mockImplementationOnce(async (key) => {
    await original(key);
    throw new Error('Lost delete acknowledgement');
  });
  await expect(releaseOwnedPrivateBlobClaims(input)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  expect(await claims(f.id)).toHaveLength(1);
  await expect(f.disk.stat(f.key)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(await releaseOwnedPrivateBlobClaims(input)).toMatchObject({
    deleted: 1,
  });
  expect(await claims(f.id)).toHaveLength(0);
});
it('keeps an owner-referenced file pending and leaves both file and claim', async () => {
  const f = await publication();
  await blockUserWrites(db, f.id);
  const remove = vi.spyOn(f.disk, 'deleteIfExists');
  expect(
    await releaseOwnedPrivateBlobClaims({
      db,
      userId: f.id,
      scope: 'core-chat',
      store: f.disk,
      references: async () => ({ owner: true, retained: true }),
    })
  ).toEqual({ deleted: 0, retained: 0, pending: 1 });
  expect(remove).not.toHaveBeenCalled();
  expect(await claims(f.id)).toHaveLength(1);
});
it('releases only the subject claim while retaining another owner or module scope', async () => {
  const f = await publication(),
    other = owner();
  await new OwnedPrivateBlobStore(
    db,
    { userId: other, scope: 'core-chat' },
    f.disk
  ).put(f.content);
  await new OwnedPrivateBlobStore(
    db,
    { userId: f.id, scope: 'other-module' },
    f.disk
  ).put(f.content);
  await blockUserWrites(db, f.id);
  const remove = vi.spyOn(f.disk, 'deleteIfExists');
  expect(
    await releaseOwnedPrivateBlobClaims({
      db,
      userId: f.id,
      scope: 'core-chat',
      store: f.disk,
      references: noReferences,
    })
  ).toMatchObject({ retained: 1 });
  expect(await claims(f.id)).toMatchObject([{ scope: 'other-module' }]);
  expect(await claims(other)).toHaveLength(1);
  expect(remove).not.toHaveBeenCalled();
  await expect(f.disk.stat(f.key)).resolves.toMatchObject({ key: f.key });
});
it('retains pre-tracking references without any foreign claim and fails closed if checking them fails', async () => {
  const f = await publication();
  await blockUserWrites(db, f.id);
  const remove = vi.spyOn(f.disk, 'deleteIfExists');
  await expect(
    releaseOwnedPrivateBlobClaims({
      db,
      userId: f.id,
      scope: 'core-chat',
      store: f.disk,
      references: async () => {
        throw new Error('Reference lookup unavailable');
      },
    })
  ).rejects.toThrow('Reference lookup unavailable');
  expect(await claims(f.id)).toHaveLength(1);
  expect(
    await releaseOwnedPrivateBlobClaims({
      db,
      userId: f.id,
      scope: 'core-chat',
      store: f.disk,
      references: async () => ({ owner: false, retained: true }),
    })
  ).toMatchObject({ retained: 1 });
  expect(await claims(f.id)).toHaveLength(0);
  expect(remove).not.toHaveBeenCalled();
  await expect(f.disk.stat(f.key)).resolves.toMatchObject({ key: f.key });
});
it('serializes concurrent cleanup retries for the same file', async () => {
  const f = await publication();
  await blockUserWrites(db, f.id);
  const remove = vi.spyOn(f.disk, 'deleteIfExists');
  const input = {
    db,
    userId: f.id,
    scope: 'core-chat',
    store: f.disk,
    references: noReferences,
  };
  const outcomes = await Promise.all([
    releaseOwnedPrivateBlobClaims(input),
    releaseOwnedPrivateBlobClaims(input),
  ]);
  expect(outcomes.reduce((sum, row) => sum + row.deleted, 0)).toBe(1);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(await claims(f.id)).toHaveLength(0);
});
it('serializes a new owner publication behind physical deletion and preserves its new claim', async () => {
  const f = await publication(),
    other = owner();
  await blockUserWrites(db, f.id);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const original = f.disk.deleteIfExists.bind(f.disk);
  vi.spyOn(f.disk, 'deleteIfExists').mockImplementationOnce(async (key) => {
    entered.resolve();
    await release.promise;
    return original(key);
  });
  const deleting = releaseOwnedPrivateBlobClaims({
    db,
    userId: f.id,
    scope: 'core-chat',
    store: f.disk,
    references: noReferences,
  });
  await entered.promise;
  const put = vi.spyOn(f.disk, 'put');
  const writing = new OwnedPrivateBlobStore(
    db,
    { userId: other, scope: 'core-chat' },
    f.disk
  ).put(f.content);
  try {
    await vi.waitFor(async () => expect(await claims(other)).toHaveLength(1));
    expect(put).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await deleting;
    await writing;
  }
  expect(await claims(f.id)).toHaveLength(0);
  expect(await claims(other)).toHaveLength(1);
  await expect(f.disk.stat(f.key)).resolves.toMatchObject({ key: f.key });
});
it('does not mistake an unavailable private volume for an already deleted file', async () => {
  const f = await publication();
  await blockUserWrites(db, f.id);
  const unavailable = new FilesystemPrivateBlobStore(
    path.join(root, 'unavailable-' + f.id)
  );
  await expect(
    releaseOwnedPrivateBlobClaims({
      db,
      userId: f.id,
      scope: 'core-chat',
      store: unavailable,
      references: noReferences,
    })
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(await claims(f.id)).toHaveLength(1);
  await expect(f.disk.stat(f.key)).resolves.toMatchObject({ key: f.key });
});
it('traverses more than one bounded page without repeatedly visiting pending claims', async () => {
  const id = owner();
  const rows = Array.from({ length: 502 }, (_, n) => ({
    userId: id,
    scope: 'core-chat',
    key: createHash('sha256')
      .update(id + ':' + n)
      .digest('hex'),
  }));
  await db.insert(privateBlobClaims).values(rows);
  await blockUserWrites(db, id);
  const store = { deleteIfExists: vi.fn().mockResolvedValue(undefined) };
  const pendingKey = rows[0]?.key;
  expect(
    await releaseOwnedPrivateBlobClaims({
      db,
      userId: id,
      scope: 'core-chat',
      store,
      references: async (_tx, key) => ({
        owner: key === pendingKey,
        retained: key === pendingKey,
      }),
    })
  ).toEqual({ deleted: 501, retained: 0, pending: 1 });
  expect(store.deleteIfExists).toHaveBeenCalledTimes(501);
  expect(await claims(id)).toMatchObject([{ key: pendingKey }]);
});

it('deletes shared bytes once when both owners concurrently finish erasure', async () => {
  const f = await publication(),
    other = owner();
  await new OwnedPrivateBlobStore(
    db,
    { userId: other, scope: 'core-chat' },
    f.disk
  ).put(f.content);
  await blockUserWrites(db, f.id);
  await blockUserWrites(db, other);
  const remove = vi.spyOn(f.disk, 'deleteIfExists');
  const results = await Promise.all(
    [f.id, other].map((userId) =>
      releaseOwnedPrivateBlobClaims({
        db,
        userId,
        scope: 'core-chat',
        store: f.disk,
        references: noReferences,
      })
    )
  );
  expect(results.reduce((n, r) => n + r.deleted, 0)).toBe(1);
  expect(results.reduce((n, r) => n + r.retained, 0)).toBe(1);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(await claims(f.id)).toHaveLength(0);
  expect(await claims(other)).toHaveLength(0);
  await expect(f.disk.stat(f.key)).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('refuses a closed publication before creating a reservation or touching private storage', async () => {
  const id = owner(),
    disk = new FilesystemPrivateBlobStore(root);
  const put = vi.spyOn(disk, 'put');
  const guard = vi.fn<PrivateBlobPublicationGuard>(async (tx) => {
    await tx.execute(sql`SELECT 1`);
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Synthetic closed resource',
    });
  });
  const guarded = createGuardedPrivateBlobStore(
    db,
    { userId: id, scope: 'synthetic-resource' },
    guard,
    disk
  );
  await expect(guarded.put(bytes)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  expect(guard).toHaveBeenCalledOnce();
  expect(put).not.toHaveBeenCalled();
  expect(await claims(id)).toEqual([]);
});

it('rechecks the publication lifetime after committing its durable claim and before filesystem put or stat', async () => {
  const id = owner(),
    disk = new FilesystemPrivateBlobStore(root);
  const put = vi.spyOn(disk, 'put'),
    stat = vi.spyOn(disk, 'stat');
  const guard = vi
    .fn<PrivateBlobPublicationGuard>()
    .mockImplementationOnce(async (tx) => {
      expect(
        await tx
          .select()
          .from(privateBlobClaims)
          .where(eq(privateBlobClaims.userId, id))
          .limit(1)
      ).toEqual([]);
    })
    .mockImplementationOnce(async (tx) => {
      expect(
        await tx
          .select()
          .from(privateBlobClaims)
          .where(eq(privateBlobClaims.userId, id))
          .limit(1)
      ).toHaveLength(1);
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Synthetic closure after reservation',
      });
    });
  const guarded = createGuardedPrivateBlobStore(
    db,
    { userId: id, scope: 'synthetic-resource' },
    guard,
    disk
  );
  await expect(guarded.put(bytes)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  expect(put).not.toHaveBeenCalled();
  expect(await claims(id)).toHaveLength(1);
  guard.mockImplementation(async () => {
    throw new TRPCError({ code: 'PRECONDITION_FAILED' });
  });
  await expect(guarded.stat(key)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  expect(stat).not.toHaveBeenCalled();
});

it('holds the blob lock before lifetime validation and claim insertion when disposal is already running', async () => {
  const id = owner(),
    disk = new FilesystemPrivateBlobStore(root),
    entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  let closed = false;
  const guard = vi.fn<PrivateBlobPublicationGuard>(async () => {
    if (closed) throw new TRPCError({ code: 'PRECONDITION_FAILED' });
  });
  const guarded = createGuardedPrivateBlobStore(
    db,
    { userId: id, scope: 'synthetic-resource' },
    guard,
    disk
  );
  const holding = db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('private-blob'), hashtext(${key}))`
    );
    entered.resolve();
    await resume.promise;
  });
  void holding.catch(() => {});
  await entered.promise;
  const putting = guarded.put(bytes);
  void putting.catch(() => {});
  try {
    await vi.waitFor(
      async () => {
        const [row] = await db.execute<{ waiting: number }>(
          sql`SELECT count(*)::int AS waiting FROM pg_locks locks JOIN pg_stat_activity activity ON activity.pid=locks.pid WHERE activity.datname=current_database() AND locks.locktype='advisory' AND NOT locks.granted`
        );
        expect(row?.waiting).toBeGreaterThan(0);
      },
      { timeout: 5000 }
    );
    expect(guard).not.toHaveBeenCalled();
    expect(await claims(id)).toEqual([]);
    closed = true;
  } finally {
    resume.resolve();
  }
  await holding;
  await expect(putting).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(await claims(id)).toEqual([]);
});
