import {
  createQueue,
  createWorker,
  getOrCreateQueue,
  getQueues,
  shutdownAllWorkers,
  takeJobScope,
  withJobScope,
} from '../infra/queue';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getScope, withScopeAsync } from '@/core/lib/infra/scope';

vi.mock('@/core/lib/infra/db-queue', () => ({
  stopAllDbQueueWorkers: vi.fn().mockResolvedValue(undefined),
}));

// vi.mock factories are hoisted above this file's declarations, so everything
// they reference must come from vi.hoisted().
const { warn, mainConn, producerConn, disconnectAll, FakeQueue, FakeWorker } =
  vi.hoisted(() => {
    class FakeQueue {
      name: string;
      opts: Record<string, unknown>;
      close = vi.fn().mockResolvedValue(undefined);
      added: unknown[][] = [];
      schedules: unknown[][] = [];
      upsertJobScheduler = vi.fn(async (...args: unknown[]) => {
        this.schedules.push(args);
      });
      batches: unknown[] = [];
      addBulk = vi.fn(async (jobs: unknown[]) => {
        this.batches.push(jobs);
        return [];
      });
      add = vi.fn(async (...args: unknown[]) => {
        this.added.push(args);
        return { id: 'job-1' };
      });
      constructor(name: string, opts: Record<string, unknown>) {
        this.name = name;
        this.opts = opts;
      }
    }
    class FakeWorker {
      name: string;
      opts: Record<string, unknown>;
      close = vi.fn().mockResolvedValue(undefined);
      on = vi.fn().mockReturnThis();
      processor: (job: { data: unknown }, token?: string) => Promise<unknown>;
      constructor(
        name: string,
        processor: (job: { data: unknown }, token?: string) => Promise<unknown>,
        opts: Record<string, unknown>
      ) {
        this.name = name;
        this.processor = processor;
        this.opts = opts;
      }
    }
    return {
      warn: vi.fn(),
      mainConn: { kind: 'main' },
      producerConn: { kind: 'producer' },
      disconnectAll: vi.fn().mockResolvedValue(undefined),
      FakeQueue,
      FakeWorker,
    };
  });
type FakeQueue = InstanceType<typeof FakeQueue>;
type FakeWorker = InstanceType<typeof FakeWorker>;

vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: vi.fn(), warn, debug: vi.fn() }),
  wasLogged: () => false,
}));
vi.mock('@/core/lib/infra/redis', () => ({
  getRedis: vi.fn(() => mainConn),
  getProducerRedis: vi.fn(() => producerConn),
  disconnectAll: (...args: unknown[]) => disconnectAll(...args),
}));
vi.mock('bullmq', () => ({ Queue: FakeQueue, Worker: FakeWorker }));

describe('queue connections', () => {
  beforeEach(() => {
    warn.mockClear();
    disconnectAll.mockClear();
  });

  it('producers use the bounded-retry connection, workers the blocking one', () => {
    const q = createQueue('email') as unknown as FakeQueue;
    expect(q.opts.connection).toBe(producerConn);
    expect(q.opts.prefix).toBeTruthy();
    expect(q.opts.defaultJobOptions).toMatchObject({ attempts: 3 });

    const w = createWorker('email', async () => {}) as unknown as FakeWorker;
    expect(w.opts.connection).toBe(mainConn);
  });

  it('getOrCreateQueue returns the existing instance for a name', () => {
    const before = getQueues().length;
    const first = getOrCreateQueue('media-processing');
    const again = getOrCreateQueue('media-processing');
    expect(again).toBe(first);
    expect(getQueues().length).toBe(before + 1);
  });

  it('shutdownAllWorkers closes everything even when one close rejects', async () => {
    const w1 = createWorker('a', async () => {}) as unknown as FakeWorker;
    const w2 = createWorker('b', async () => {}) as unknown as FakeWorker;
    w1.close.mockRejectedValue(new Error('boom'));
    const queues = [...getQueues()] as unknown as FakeQueue[];

    await expect(shutdownAllWorkers()).resolves.toBeUndefined();

    expect(w2.close).toHaveBeenCalled();
    for (const q of queues) expect(q.close).toHaveBeenCalled();
    expect(disconnectAll).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Failed to close worker',
      expect.objectContaining({ name: 'a', error: 'boom' })
    );
  });
});

type Producer = { add: (name: string, data: unknown) => Promise<unknown> };
describe('job scope', () => {
  it('carries the brand scope of the producer in job data and restores it for the processor', async () => {
    const q = createQueue(
      'scoped-' + crypto.randomUUID()
    ) as unknown as FakeQueue;
    const producer = q as unknown as Producer;
    await withScopeAsync('alpha', () =>
      producer.add('send', { to: 'synthetic@example.test' })
    );
    await producer.add('send', { to: 'plain@example.test' });
    expect(q.added).toEqual([
      [
        'send',
        { to: 'synthetic@example.test', __indigoScope: 'alpha' },
        undefined,
      ],
      ['send', { to: 'plain@example.test' }, undefined],
    ]);

    const seen: { scope: string | null; data: unknown }[] = [];
    const worker = createWorker('scoped', async (job) => {
      seen.push({ scope: getScope(), data: job.data });
    }) as unknown as FakeWorker;
    await worker.processor({ data: { to: 'a', __indigoScope: 'roleplay' } });
    await worker.processor({ data: { to: 'b' } });
    expect(seen).toEqual([
      { scope: 'roleplay', data: { to: 'a' } },
      { scope: null, data: { to: 'b' } },
    ]);
  });
});

it('shares queue monitoring and shutdown between separately loaded startup and dashboard bundles', async () => {
  const tag = 'bundle-' + crypto.randomUUID();
  const producer = createQueue(tag);
  const worker = createWorker(tag, async () => {});
  if (!producer || !worker) throw Error('Missing fixture');
  vi.resetModules();
  const route = await import('../infra/queue');
  expect(route.getQueues).not.toBe(getQueues);
  expect(route.getQueues().find((q) => q.name === tag)).toBe(producer);
  expect(route.createQueue(tag)).toBe(producer);
  expect(route.getOrCreateQueue(tag)).toBe(producer);
  expect(route.getQueues().filter((q) => q.name === tag)).toHaveLength(1);
  await route.shutdownAllWorkers();
  expect(producer.close).toHaveBeenCalledOnce();
  expect(worker.close).toHaveBeenCalledOnce();
  expect(getQueues()).toHaveLength(0);
  expect(route.getQueues()).toHaveLength(0);
});

it('ignores a caller-supplied scope even outside a scoped request', async () => {
  const input = Object.freeze({ id: 42, __indigoScope: 'foreign' });
  expect(withJobScope(input)).toEqual({ id: 42 });
  expect(
    await withScopeAsync('owner', async () => withJobScope(input))
  ).toEqual({ id: 42, __indigoScope: 'owner' });
  expect(input.__indigoScope).toBe('foreign');
  expect(
    withJobScope({
      value: 'kept',
      __indigoScope: { scope: 'other', version: 1 },
    })
  ).toEqual({ value: 'kept' });
});
it('restores scoped arrays and primitives after a JSON round trip and retry', async () => {
  for (const data of [[{ id: 1 }], 'hello', null, 0, false]) {
    const wire = await withScopeAsync('second', async () =>
      JSON.stringify(withJobScope(data))
    );
    for (let attempt = 0; attempt < 2; attempt++)
      expect(takeJobScope(JSON.parse(wire))).toEqual({ scope: 'second', data });
    expect(takeJobScope(withJobScope(data))).toEqual({ scope: null, data });
  }
  expect(() =>
    takeJobScope({ __indigoScope: { version: 2, scope: 'second' }, value: 1 })
  ).toThrow('Invalid');
  expect(() => takeJobScope({ __indigoScope: false })).toThrow('Invalid');
});
it('stamps every bulk job independently and keeps the original options', async () => {
  const q = createQueue('bulk-' + crypto.randomUUID());
  if (!q) throw new Error('Missing fixture');
  const jobs = [
    {
      name: 'a',
      data: { id: 1, __indigoScope: 'untrusted' },
      opts: { attempts: 2 },
    },
    { name: 'b', data: [1, 2] },
  ];
  await withScopeAsync('first', () => q.addBulk(jobs));
  await q.addBulk(jobs);
  expect((q as unknown as FakeQueue).batches).toEqual([
    [
      {
        name: 'a',
        data: { id: 1, __indigoScope: 'first' },
        opts: { attempts: 2 },
      },
      {
        name: 'b',
        data: { __indigoScope: { version: 1, scope: 'first' }, value: [1, 2] },
      },
    ],
    [
      { name: 'a', data: { id: 1 }, opts: { attempts: 2 } },
      { name: 'b', data: [1, 2] },
    ],
  ]);
  expect(jobs[0]?.data).toEqual({ id: 1, __indigoScope: 'untrusted' });
});

it('keeps a custom JSON representation inside its job without granting its marker', async () => {
  const payload = { toJSON: () => ({ id: 42, __indigoScope: 'foreign' }) };
  for (const site of [null, 'first']) {
    const wire = await withScopeAsync(site, async () =>
      JSON.stringify(withJobScope(payload))
    );
    expect(takeJobScope(JSON.parse(wire))).toEqual({
      scope: site,
      data: { id: 42 },
    });
  }
  const inherited = Object.create({ __indigoScope: 'other' }) as object;
  expect(takeJobScope(inherited).scope).toBeNull();
  expect(() =>
    takeJobScope({ __indigoScope: { scope: 'first', version: 1, extra: true } })
  ).toThrow('Invalid');
});

it('uses the scheduling scope even with a missing template or a forged marker', async () => {
  const q = createQueue('schedules-' + crypto.randomUUID());
  if (!q) throw new Error('Missing fixture');
  const repeat = { every: 60000 };
  const template = {
    name: 'refresh',
    data: { id: 5, __indigoScope: 'forged' },
  };
  await q.upsertJobScheduler('global', repeat, template);
  await withScopeAsync('owner', () =>
    q.upsertJobScheduler('owner', repeat, template)
  );
  await withScopeAsync('owner', () => q.upsertJobScheduler('empty', repeat));
  expect((q as unknown as FakeQueue).schedules).toEqual([
    ['global', repeat, { name: 'refresh', data: { id: 5 } }],
    [
      'owner',
      repeat,
      { name: 'refresh', data: { id: 5, __indigoScope: 'owner' } },
    ],
    ['empty', repeat, { data: { __indigoScope: 'owner' } }],
  ]);
  expect(template.data.__indigoScope).toBe('forged');
});
it.each(['owner', null])(
  'keeps the original %s scope across processor updates, retries and failed writes',
  async (owner) => {
    const writes: unknown[] = [];
    const controller = new AbortController();
    const job = {
      data: owner ? { __indigoScope: owner } : {},
      async updateData(value: unknown) {
        this.data = value as object;
        writes.push(JSON.parse(JSON.stringify(value)));
        if (writes.length === 2) throw Error('failed checkpoint');
      },
    };
    const worker = createWorker(
      'checkpoint-' + crypto.randomUUID(),
      async (current, token, signal) => {
        expect(token).toBe('lock');
        expect(signal).toBe(controller.signal);
        await withScopeAsync('unrelated', () =>
          current.updateData({ id: 42, __indigoScope: 'foreign' })
        );
        expect(current.data).toEqual({ id: 42 });
        await expect(current.updateData([1, 2])).rejects.toThrow(
          'failed checkpoint'
        );
        expect(current.data).toEqual([1, 2]);
        expect(getScope()).toBe(owner);
      }
    ) as unknown as {
      processor: (
        job: unknown,
        token: string,
        signal: AbortSignal
      ) => Promise<unknown>;
    };
    await worker.processor(job, 'lock', controller.signal);
    expect(writes.map(takeJobScope)).toEqual([
      { scope: owner, data: { id: 42 } },
      { scope: owner, data: [1, 2] },
    ]);
  }
);
