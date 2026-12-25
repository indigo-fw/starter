// @vitest-environment node
import { createContactSync, isMailbox } from '../contact-sync';
import type { ContactList } from '../contacts';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';

import { createPostgresClient } from '@/core/lib/infra/postgres';
import { runHook } from '@/core/lib/module/module-hooks';
import type { DrizzleDB } from '@/server/db';
import * as schema from '@/server/db/schema';
import { user } from '@/server/db/schema/auth';
import { saasTaskQueue as tasks } from '@/server/db/schema/task-queue';

const runtime = vi.hoisted(() => ({ db: undefined as DrizzleDB | undefined }));
vi.mock('@/server/db', () => ({
  get db() {
    if (!runtime.db) throw Error('Use isolated DB');
    return runtime.db;
  },
}));

let db: DrizzleDB;
let client: ReturnType<typeof createPostgresClient>;
const QUEUE = 'synthetic-contacts';
const list = {
  id: 'synthetic',
  save: vi.fn<ContactList['save']>(async () => {}),
  move: vi.fn<ContactList['move']>(async () => {}),
  forget: vi.fn<ContactList['forget']>(async () => {}),
  event: vi.fn<NonNullable<ContactList['event']>>(async () => {}),
};
const facts = { wanted: true, isNew: true, plan: 'free' };
const lists = vi.fn(() => [list as ContactList]);
const events = vi.fn(
  async (): Promise<{ key: string; userId: string; name: string }[]> => []
);
const every = () => sql`SELECT id FROM "user" WHERE name='Contact sync'`;
const sync = createContactSync({
  name: QUEUE,
  lists,
  changed: every,
  active: every,
  events,
  accepts: (email) => !email.endsWith('@guests.example.com'),
  read: async (database, ids) =>
    (
      await database
        .select({ id: user.id, email: user.email })
        .from(user)
        .where(
          sql`${user.id} IN (${sql.join(
            ids.map((id) => sql`${id}`),
            sql`,`
          )})`
        )
        .limit(200)
    ).map(({ id, email }) => ({
      id,
      email,
      wanted: facts.wanted,
      isNew: facts.isNew,
      attributes: { PLAN: facts.plan },
    })),
});
const queued = () =>
  db
    .select()
    .from(tasks)
    .where(eq(tasks.queue, QUEUE))
    .orderBy(tasks.createdAt)
    .limit(20);
async function person(email: string) {
  const id = crypto.randomUUID();
  await db.insert(user).values({ id, email, name: 'Contact sync' });
  return id;
}
/** Runs the newest job and marks it done, as the worker does. */
async function work() {
  const job = (await queued()).at(-1)!;
  await sync.processJob(db, job.payload, job.id);
  await db
    .update(tasks)
    .set({ status: 'completed' })
    .where(eq(tasks.id, job.id));
  return job.payload as Record<string, unknown>;
}

beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Disposable test DB required');
  client = createPostgresClient(url.href, { max: 4, onnotice: () => {} });
  db = drizzle(client, { schema });
  runtime.db = db;
  sync.installErasure(db);
});
beforeEach(() => {
  vi.clearAllMocks();
  for (const name of ['EMAIL_DRY_RUN', 'MOCK_AI', 'INDIGO_ROBOTS_PROFILE'])
    vi.stubEnv(name, '');
  Object.assign(facts, { wanted: true, isNew: true, plan: 'free' });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await db.delete(tasks).where(eq(tasks.queue, QUEUE));
  await db.delete(user).where(eq(user.name, 'Contact sync'));
});
afterAll(() => client.end());

it('queues one job without an address for two servers, and nothing when unchanged', async () => {
  const id = await person('one@customers.example.com');
  await Promise.all([sync.sweepChanges(db), sync.sweepActive(db)]);
  const jobs = await queued();
  expect(jobs).toHaveLength(1);
  expect(jobs[0]!.payload).toMatchObject({ op: 'save', id, join: true });
  expect(JSON.stringify(jobs[0]!.payload)).not.toContain('@');
  await work();
  expect(list.save).toHaveBeenCalledWith(
    expect.objectContaining({
      email: 'one@customers.example.com',
      list: 'join',
    })
  );
  await sync.sweepChanges(db);
  expect(await queued()).toHaveLength(1);
});

it('joins again only after a choice in the account, never because of an edit', async () => {
  await person('two@customers.example.com');
  facts.isNew = false;
  await sync.sweepChanges(db);
  expect(await work()).toMatchObject({ join: false });
  facts.isNew = true;
  facts.plan = 'paid';
  await sync.sweepChanges(db);
  expect(await work()).toMatchObject({ join: false });
  facts.wanted = false;
  await sync.sweepChanges(db);
  await work();
  facts.wanted = true;
  await sync.sweepChanges(db);
  await work();
  expect(list.save.mock.calls.map(([state]) => state.list)).toEqual([
    'keep',
    'keep',
    'leave',
    'join',
  ]);
});

it('keeps an unfinished first join when the member changes meanwhile', async () => {
  await person('three@customers.example.com');
  await sync.sweepChanges(db);
  facts.isNew = false;
  facts.plan = 'paid';
  await sync.sweepChanges(db);
  expect((await queued()).at(-1)!.payload).toMatchObject({ join: true });
});

it('queues and sends nothing on a held installation or without a service', async () => {
  const id = await person('four@customers.example.com');
  const jobs = [
    { op: 'save', id, digest: 'old', wanted: true, join: true },
    { op: 'event', userId: id, name: 'activated' },
    { op: 'forget', email: 'four@customers.example.com' },
  ];
  const everything = async () => {
    await sync.sweepChanges(db);
    await sync.sweepActive(db);
    await runHook('user.anonymize.prepare', id);
    await runHook('user.emailChanged', id, 'before@customers.example.com');
    for (const job of jobs) await sync.processJob(db, job);
  };
  vi.stubEnv('EMAIL_DRY_RUN', '1');
  await everything();
  vi.stubEnv('EMAIL_DRY_RUN', '');
  lists.mockReturnValue([]);
  await everything();
  lists.mockImplementation(() => [list]);
  expect(await queued()).toEqual([]);
  for (const call of [list.save, list.event, list.forget, list.move])
    expect(call).not.toHaveBeenCalled();
  await expect(sync.processJob(db, { op: 'other' })).rejects.toThrow();
});

it('erases and moves contacts, and removes the address from the queue', async () => {
  const id = await person('after@customers.example.com');
  await runHook('user.emailChanged', id, 'before@customers.example.com');
  await work();
  expect(list.move).toHaveBeenCalledWith(
    'before@customers.example.com',
    'after@customers.example.com'
  );
  await runHook('user.anonymize.prepare', id);
  await runHook('user.beforeDelete', id);
  await work();
  expect(list.forget).toHaveBeenCalledExactlyOnceWith(
    'after@customers.example.com'
  );
  // Erased before a move ran: the former address is erased too.
  await runHook('user.emailChanged', id, 'older@customers.example.com');
  await db
    .update(user)
    .set({ email: `x-${id}@gdpr.invalid` })
    .where(eq(user.id, id));
  await work();
  expect(list.forget).toHaveBeenLastCalledWith('older@customers.example.com');
  const jobs = await queued();
  expect(jobs).toHaveLength(3);
  expect(JSON.stringify(jobs.map((job) => job.payload))).not.toContain('@');
});

it('keeps the address of a failed erasure for the retry', async () => {
  const id = await person('five@customers.example.com');
  await runHook('user.beforeDelete', id);
  list.forget.mockRejectedValueOnce(Error('synthetic outage'));
  const [job] = await queued();
  await expect(sync.processJob(db, job!.payload, job!.id)).rejects.toThrow();
  expect((await queued())[0]!.payload).toMatchObject({
    email: 'five@customers.example.com',
  });
});

it('sends an event once and only to a member who allows it', async () => {
  const id = await person('six@customers.example.com');
  events.mockResolvedValue([{ key: 'paid:1', userId: id, name: 'activated' }]);
  await Promise.all([sync.sweepChanges(db), sync.sweepChanges(db)]);
  const jobs = (await queued()).filter(
    ({ payload }) => (payload as { op: string }).op === 'event'
  );
  expect(jobs).toHaveLength(1);
  facts.wanted = false;
  await sync.processJob(db, jobs[0]!.payload, jobs[0]!.id);
  expect(list.event).not.toHaveBeenCalled();
  facts.wanted = true;
  await sync.processJob(db, jobs[0]!.payload, jobs[0]!.id);
  expect(list.event).toHaveBeenCalledWith(
    'six@customers.example.com',
    'activated'
  );
  events.mockResolvedValue([]);
});

it('never queues a placeholder address or one the product refuses', async () => {
  for (const email of [
    'x@gdpr.invalid',
    'x@deleted.local',
    '--deleted-1@customers.example.com',
    'x@shop.test',
    'no address',
  ])
    expect(isMailbox(email), email).toBe(false);
  expect(isMailbox('x@customers.example.com')).toBe(true);
  await person('x@guests.example.com');
  await person(`x-${crypto.randomUUID()}@gdpr.invalid`);
  await sync.sweepChanges(db);
  expect(await queued()).toEqual([]);
});
