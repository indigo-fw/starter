import {
  isCronQueue,
  registerCronJob,
  startCronScheduler,
} from '../infra/cron';
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  waiting: [] as { id: string }[],
  broken: false,
  steps: [] as string[],
  enqueue: vi.fn(),
  start: vi.fn(),
}));
vi.mock('../infra/redis', () => ({ getRequestRedis: () => null }));
vi.mock('../infra/queue', () => ({
  createQueue: () => null,
  createWorker: vi.fn(),
}));
vi.mock('../infra/db-queue', () => ({
  enqueueTask: state.enqueue,
  startDbQueueWorker: state.start,
}));
vi.mock('@/server/db', () => {
  const query = {
    from: () => query,
    where: () => query,
    limit: async () => {
      if (state.broken) throw new Error('Synthetic');
      state.steps.push('look');
      return state.waiting;
    },
  };
  const tx = {
    select: () => query,
    execute: async () => state.steps.push('lock'),
  };
  return {
    db: { transaction: (run: (value: typeof tx) => unknown) => run(tx) },
  };
});

const handler = vi.fn();
registerCronJob({ name: 'synthetic', pattern: '1-59/2 * * * *', handler });
beforeEach(() => {
  vi.clearAllMocks();
  state.waiting = [];
  state.broken = false;
  state.steps = [];
  state.enqueue.mockResolvedValue('id');
});
const worker = async () => {
  await startCronScheduler();
  const [name, run, interval, before] = state.start.mock.calls[0] as [
    string,
    () => Promise<void>,
    number,
    () => Promise<void>,
  ];
  expect([name, interval]).toEqual(['synthetic', 60_000]);
  return { run, before };
};

it('seeds one next run before a poll and none while one waits', async () => {
  const { before } = await worker();
  await before();
  expect(state.enqueue).toHaveBeenCalledTimes(1);
  const { runAfter } = state.enqueue.mock.calls[0][2] as { runAfter: Date };
  expect(runAfter.getTime() - Date.now()).toBeLessThanOrEqual(120_000);
  state.waiting = [{ id: 'waiting' }];
  await before();
  expect(state.enqueue).toHaveBeenCalledTimes(1);
});

it('leaves a failed run to the queue and seeds again after it died', async () => {
  const { run, before } = await worker();
  handler.mockRejectedValueOnce(new Error('Synthetic'));
  await expect(run()).rejects.toThrow('Synthetic');
  expect(state.enqueue).not.toHaveBeenCalled();
  await before();
  expect(state.enqueue).toHaveBeenCalledTimes(1);
});

it('adds no second chain when the queue cannot be read', async () => {
  const { before } = await worker();
  state.broken = true;
  await expect(before()).resolves.toBeUndefined();
  expect(state.enqueue).not.toHaveBeenCalled();
});

it('gives a run that was put back no successor of its own', async () => {
  const { run } = await worker();
  await run();
  expect(state.steps).toEqual(['lock', 'look']);
  expect(state.enqueue).toHaveBeenCalledTimes(1);
  expect(state.enqueue.mock.calls[0][2]).toHaveProperty('tx');
  state.waiting = [{ id: 'waiting' }];
  await run();
  expect(handler).toHaveBeenCalledTimes(2);
  expect(state.enqueue).toHaveBeenCalledTimes(1);
});

it('knows its own queues and keeps one job per name', async () => {
  registerCronJob({ name: 'synthetic', pattern: '1-59/2 * * * *', handler });
  expect([isCronQueue('synthetic'), isCronQueue('email')]).toEqual([
    true,
    false,
  ]);
  await startCronScheduler();
  expect(state.start).toHaveBeenCalledTimes(1);
});
