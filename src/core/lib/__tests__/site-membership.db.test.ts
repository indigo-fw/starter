import { blockUserWrites } from '../analytics/user-write-fence';
import {
  ensureSiteMembership,
  eraseSiteMemberships,
  exportSiteMemberships,
} from '../site/membership';
import { eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import type { DrizzleDB } from '@/server/db';
import * as schema from '@/server/db/schema';
import { user } from '@/server/db/schema/auth';
import { siteMembers } from '@/server/db/schema/site-members';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const runtime = vi.hoisted(() => ({ db: undefined as DrizzleDB | undefined }));
vi.mock('@/server/db', () => ({
  get db() {
    if (!runtime.db) throw new Error('Missing synthetic DB');
    return runtime.db;
  },
}));
let client: ReturnType<typeof postgres>;
const users: string[] = [];
function db() {
  if (!runtime.db) throw new Error('Missing synthetic DB');
  return runtime.db;
}
beforeAll(() => {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('Test DB required');
  const url = new URL(raw);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local DB required');
  client = postgres(raw, { max: 4 });
  runtime.db = drizzle(client, { schema }) as unknown as DrizzleDB;
});
afterAll(async () => {
  await db().delete(user).where(inArray(user.id, users));
  await db()
    .delete(userWriteFences)
    .where(inArray(userWriteFences.userId, users));
  await client.end();
});
async function customer() {
  const id = crypto.randomUUID();
  users.push(id);
  await db()
    .insert(user)
    .values({ id, name: 'Synthetic', email: id + '@example.test' });
  return id;
}
async function memberships(userId: string) {
  return db()
    .select()
    .from(siteMembers)
    .where(eq(siteMembers.userId, userId))
    .limit(20);
}

it('records each site once per account without duplicating the account', async () => {
  const userId = await customer();
  await Promise.all([
    ensureSiteMembership(userId, 'alpha'),
    ensureSiteMembership(userId, 'alpha'),
    ensureSiteMembership(userId, 'roleplay'),
  ]);
  await ensureSiteMembership(userId, 'roleplay');
  expect((await memberships(userId)).map((m) => m.siteId).sort()).toEqual([
    'alpha',
    'roleplay',
  ]);
  expect(
    await db().select().from(user).where(eq(user.id, userId)).limit(5)
  ).toHaveLength(1);
});

it('exports memberships and erases them; an erased account gains none', async () => {
  const userId = await customer();
  await ensureSiteMembership(userId, 'alpha');
  expect(await exportSiteMemberships(db(), userId)).toMatchObject([
    { siteId: 'alpha' },
  ]);
  await blockUserWrites(db(), userId);
  const { withUserErasureWrite } =
    await import('../analytics/user-write-fence');
  await withUserErasureWrite(db(), userId, (tx) =>
    eraseSiteMemberships(tx, userId)
  );
  expect(await memberships(userId)).toHaveLength(0);
  // The write fence refuses a late first visit; the request itself is not broken.
  await expect(
    ensureSiteMembership(userId, 'roleplay')
  ).resolves.toBeUndefined();
  expect(await memberships(userId)).toHaveLength(0);
});

it('rejects a malformed site id at the database', async () => {
  const userId = await customer();
  await expect(
    db().insert(siteMembers).values({ userId, siteId: 'Bad Site' })
  ).rejects.toThrow();
});
