import {
  enqueueTask,
  pollAndProcess,
  recoverStaleTasks,
} from '../infra/db-queue';
import { type DbTaskContext, createTaskLease } from '../infra/db-task-lease';
import { getScope, withScopeAsync } from '../infra/scope';
import { type PostgresJsDatabase, drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

const state = vi.hoisted(() => ({
  db: undefined as PostgresJsDatabase | undefined,
}));
vi.mock('@/server/db', () => ({
  get db() {
    if (!state.db) throw new Error('Test database unavailable');
    return state.db;
  },
}));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const schema = 'queue_lease_test_' + crypto.randomUUID().replaceAll('-', '');
let admin: ReturnType<typeof postgres>;
let writer: ReturnType<typeof postgres>;
let other: ReturnType<typeof postgres>;
let writerPid: number;
let otherPid: number;
function gate() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
beforeAll(async () => {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('Local isolated database required');
  const url = new URL(raw);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    (!/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname) &&
      process.env.INDIGO_TEST_DATABASE !== url.pathname.slice(1))
  )
    throw new Error('Isolated local test database required');
  admin = postgres(raw, { max: 1, onnotice: () => {} });
  await admin.unsafe('CREATE SCHEMA ' + schema);
  await admin.unsafe(
    'CREATE TABLE ' +
      schema +
      '.saas_task_queue (LIKE public.saas_task_queue INCLUDING DEFAULTS INCLUDING INDEXES INCLUDING CONSTRAINTS)'
  );
  writer = postgres(raw, {
    max: 1,
    connection: { search_path: schema },
    onnotice: () => {},
  });
  other = postgres(raw, {
    max: 1,
    connection: { search_path: schema },
    onnotice: () => {},
  });
  state.db = drizzle(writer);
  writerPid = Number((await writer`SELECT pg_backend_pid() AS pid`)[0]?.pid);
  otherPid = Number((await other`SELECT pg_backend_pid() AS pid`)[0]?.pid);
});
afterEach(async () => {
  vi.useRealTimers();
  await admin.unsafe('DELETE FROM ' + schema + '.saas_task_queue');
});
afterAll(async () => {
  await writer?.end({ timeout: 5 });
  await other?.end({ timeout: 5 });
  if (admin)
    try {
      if (!/^queue_lease_test_[a-f0-9]{32}$/.test(schema))
        throw new Error('Invalid scratch schema');
      await admin.unsafe('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await admin.end({ timeout: 5 });
    }
});
async function row(id: string) {
  return (
    await admin.unsafe(
      'SELECT * FROM ' + schema + '.saas_task_queue WHERE id=$1',
      [id]
    )
  )[0];
}
async function expired(id: string, token: string | null, attempts = 0) {
  await admin.unsafe(
    'UPDATE ' +
      schema +
      ".saas_task_queue SET status='processing', lock_token=$2, locked_until=timezone('UTC',clock_timestamp()) - interval '1 second', attempts=$3 WHERE id=$1",
    [id, token, attempts]
  );
}
async function blocked() {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    const [r] =
      await admin`SELECT ${otherPid}::int = ANY(pg_blocking_pids(${writerPid}::int)) AS blocked`;
    if (r?.blocked) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Expected recovery to wait for owner row lock');
}

describe('queue execution leases with independent PostgreSQL connections', () => {
  it.each(['success', 'failure'])(
    'a late %s cannot overwrite a replacement handler',
    async (outcome) => {
      const id = await enqueueTask('lease-race', { synthetic: true });
      const firstStarted = gate(),
        releaseFirst = gate(),
        secondStarted = gate(),
        releaseSecond = gate();
      const first = pollAndProcess('lease-race', async () => {
        firstStarted.resolve();
        await releaseFirst.promise;
        if (outcome === 'failure') throw new Error('late synthetic failure');
        return { worker: 'old' };
      });
      await firstStarted.promise;
      const original = await row(id);
      await expired(id, String(original?.lock_token));
      expect(await recoverStaleTasks('lease-race')).toBe(1);
      await admin.unsafe(
        'UPDATE ' +
          schema +
          ".saas_task_queue SET run_after=timezone('UTC',clock_timestamp()) - interval '1 second' WHERE id=$1",
        [id]
      );
      const second = pollAndProcess('lease-race', async () => {
        secondStarted.resolve();
        await releaseSecond.promise;
        return { worker: 'new' };
      });
      try {
        await secondStarted.promise;
        const replacement = await row(id);
        expect(replacement?.lock_token).not.toBe(original?.lock_token);
        releaseFirst.resolve();
        expect(await first).toBe(0);
        expect(await row(id)).toMatchObject({
          status: 'processing',
          lock_token: replacement?.lock_token,
          attempts: 1,
          result: null,
        });
      } finally {
        releaseFirst.resolve();
        releaseSecond.resolve();
        await first;
        await second;
      }
      expect(await row(id)).toMatchObject({
        status: 'completed',
        result: { worker: 'new' },
        lock_token: null,
        locked_until: null,
        attempts: 1,
      });
    }
  );

  it('persists the brand scope with the task and restores it for the handler', async () => {
    const scoped = await withScopeAsync('alpha', () =>
      enqueueTask('scoped', { synthetic: true })
    );
    const plain = await enqueueTask('scoped', { synthetic: true });
    expect((await row(scoped))?.scope).toBe('alpha');
    expect((await row(plain))?.scope).toBeNull();
    const seen: (string | null)[] = [];
    const record = async () => {
      seen.push(getScope());
      return null;
    };
    await pollAndProcess('scoped', record);
    await pollAndProcess('scoped', record);
    expect(seen.sort()).toEqual([null, 'alpha'].sort());
    expect((await row(scoped))?.status).toBe('completed');
  });

  it('rechecks expiry after a concurrent owner renewal wins the row lock', async () => {
    const id = await enqueueTask('renew-race', {});
    await expired(id, crypto.randomUUID());
    const changed = gate(),
      release = gate();
    const renewing = other.begin(async (tx) => {
      await tx.unsafe(
        "UPDATE saas_task_queue SET locked_until=timezone('UTC',clock_timestamp()) + interval '5 minutes' WHERE id=$1",
        [id]
      );
      changed.resolve();
      await release.promise;
    });
    await changed.promise;
    const recovering = recoverStaleTasks('renew-race');
    try {
      await blocked();
    } finally {
      release.resolve();
      await renewing;
    }
    expect(await recovering).toBe(0);
    expect(await row(id)).toMatchObject({ status: 'processing', attempts: 0 });
  });

  it('counts only successful stale transitions and recovers pre-upgrade null tokens', async () => {
    const id = await enqueueTask('legacy', {}, { maxAttempts: 2 });
    await expired(id, null, 1);
    const results = await Promise.all([
      recoverStaleTasks('legacy'),
      recoverStaleTasks('legacy'),
    ]);
    expect(results.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await row(id)).toMatchObject({
      status: 'dead',
      attempts: 2,
      lock_token: null,
    });
  });

  it('renews an active lease using the database clock without changing its token', async () => {
    const id = await enqueueTask('heartbeat', {});
    const token = crypto.randomUUID();
    await admin.unsafe(
      'UPDATE ' +
        schema +
        ".saas_task_queue SET status='processing', lock_token=$2, locked_until=timezone('UTC',clock_timestamp()) + interval '30 seconds' WHERE id=$1",
      [id, token]
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const lease = createTaskLease(id, token, Date.now());
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await lease.stop();
    } finally {
      await lease.stop();
      vi.useRealTimers();
    }
    const [result] = await admin.unsafe(
      "SELECT lock_token, locked_until > timezone('UTC',clock_timestamp()) + interval '4 minutes' AS extended FROM " +
        schema +
        '.saas_task_queue WHERE id=$1',
      [id]
    );
    expect(result).toMatchObject({ lock_token: token, extended: true });
    expect(lease.context.signal.aborted).toBe(false);
  });

  it('checks ownership and expiry against current database state', async () => {
    const id = await enqueueTask('active-check', {});
    const token = crypto.randomUUID();
    await admin.unsafe(
      'UPDATE ' +
        schema +
        ".saas_task_queue SET status='processing', lock_token=$2, locked_until=timezone('UTC',clock_timestamp()) + interval '5 minutes' WHERE id=$1",
      [id, token]
    );
    const lease = createTaskLease(id, token, Date.now());
    try {
      await lease.context.assertActive();
      await expired(id, token);
      await expect(lease.context.assertActive()).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      expect(lease.context.signal.aborted).toBe(true);
    } finally {
      await lease.stop();
    }
  });

  it('exposes lease loss to a cooperative handler without acknowledging its work', async () => {
    const id = await enqueueTask('cooperative', {});
    let context: DbTaskContext | undefined;
    const started = gate(),
      release = gate();
    const work = pollAndProcess('cooperative', async (_payload, current) => {
      context = current;
      started.resolve();
      await release.promise;
      await current.assertActive();
      return null;
    });
    await started.promise;
    try {
      await expired(id, String((await row(id))?.lock_token));
      release.resolve();
      expect(await work).toBe(0);
      expect(context?.signal.aborted).toBe(true);
      expect(await row(id)).toMatchObject({
        status: 'processing',
        attempts: 0,
      });
      expect(await recoverStaleTasks('cooperative')).toBe(1);
    } finally {
      release.resolve();
      await work;
    }
  });
});
