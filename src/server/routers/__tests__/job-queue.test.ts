import { jobQueueRouter } from '../job-queue';
import { createMockCtx } from './test-helpers';
import { beforeEach, expect, it, vi } from 'vitest';

import { registerCronJob } from '@/core/lib/infra/cron';
import { withScope } from '@/core/lib/infra/scope';
import { Role, type UserRole } from '@/core/policy';
import type { Context } from '@/server/trpc';

const queues = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/core/lib/infra/audit', () => ({ logAudit: audit }));
vi.mock('@/core/lib/infra/queue', () => ({ getQueues: queues }));
vi.mock('@/core/lib/api/trpc-rate-limit', () => ({ applyRateLimit: vi.fn() }));

const job = {
  id: '42',
  name: 'send-template',
  timestamp: 123,
  attemptsMade: 1,
  data: {
    to: 'private@example.test',
    token: 'private-link',
    secret: 'webhook-key',
  },
  failedReason: 'raw provider details private@example.test',
  retry: vi.fn(),
  remove: vi.fn(),
  isFailed: vi.fn(),
};
const read = vi.fn();
const queue = 'email';
const action = { queue, jobId: job.id };
function caller(role: UserRole = Role.ADMIN, headers = new Headers()) {
  return jobQueueRouter.createCaller(
    createMockCtx({
      headers,
      session: {
        user: { id: 'staff', role },
        session: { id: 'browser', userId: 'staff' },
      },
    }) as unknown as Context
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  job.isFailed.mockResolvedValue(true);
  read.mockResolvedValue([job]);
  queues.mockReturnValue([
    {
      name: queue,
      getJob: async () => job,
      getWaiting: read,
      getActive: read,
      getFailed: read,
      getJobs: read,
      getCompleted: read,
      getDelayed: read,
    },
  ]);
});
for (const status of [
  'waiting',
  'active',
  'failed',
  'completed',
  'delayed',
] as const) {
  it('exposes metadata only for ' + status, async () => {
    const rows = await caller().list({ queue, status });
    expect(rows).toEqual([
      {
        id: '42',
        name: 'send-template',
        timestamp: 123,
        processedOn: null,
        finishedOn: null,
        attemptsMade: 1,
        failedReason: 'Job failed',
      },
    ]);
    expect(read).toHaveBeenCalledWith(0, 19);
  });
}
it('sanitizes backend failures', async () => {
  read.mockRejectedValueOnce(Error('secret'));
  await expect(
    caller().list({ queue, status: 'failed' })
  ).rejects.toMatchObject({ message: 'Queue unavailable' });
  job.remove.mockRejectedValueOnce(Error('secret'));
  await expect(caller().remove(action)).rejects.toMatchObject({
    message: 'Queue unavailable',
  });
});
it('prevents stale and mismatched retry or removal', async () => {
  job.isFailed.mockResolvedValue(false);
  await expect(caller().retry(action)).rejects.toMatchObject({
    code: 'CONFLICT',
  });
  await expect(
    caller().remove({ queue, jobId: 'stale' })
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(job.remove).not.toHaveBeenCalled();
  expect(job.retry).not.toHaveBeenCalled();
});
it('keeps matching retry and removal for the platform administrator', async () => {
  await caller(Role.SUPERADMIN).retry(action);
  expect(job.retry).toHaveBeenCalledWith('failed');
  await caller(Role.SUPERADMIN).remove(action);
  expect(job.remove).toHaveBeenCalledOnce();
});
it('rejects editors, delegated credentials and site-scoped administrators before reading shared queues', async () => {
  for (const access of [
    caller(Role.EDITOR),
    caller(Role.ADMIN, new Headers({ authorization: 'Bearer test' })),
    caller(Role.ADMIN, new Headers({ 'x-api-key': 'test' })),
  ]) {
    await expect(
      access.list({ queue, status: 'waiting' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  await expect(
    withScope('other', () => caller().remove(action))
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(queues).not.toHaveBeenCalled();
});

it('does not let the general queue bypass the chat administrator requirement', async () => {
  queues.mockReturnValue([
    { name: 'chat-summarize', getJob: async () => job, getFailed: read },
  ]);
  const target = { queue: 'chat-summarize', jobId: '42' };
  await expect(caller().retry(target)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  await expect(caller().remove(target)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  await expect(
    caller().list({ queue: target.queue, status: 'failed' })
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(await caller().stats()).toEqual({});
  expect(job.retry).not.toHaveBeenCalled();
  expect(job.remove).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  await caller(Role.SUPERADMIN).retry(target);
  expect(job.retry).toHaveBeenCalledOnce();
});

it('changes only jobs that are still failed, and only for allowed staff', async () => {
  const taken = {
    ...job,
    id: '43',
    retry: vi.fn(),
    remove: vi.fn(),
    isFailed: vi.fn().mockResolvedValue(false),
  };
  read.mockResolvedValue([job, taken]);
  expect(await caller().failed({ queue, action: 'retry' })).toEqual({
    done: 1,
  });
  expect(read).toHaveBeenCalledWith(['failed'], 0, 199, true);
  expect(job.retry).toHaveBeenCalledWith('failed');
  expect(await caller().failed({ queue, action: 'remove' })).toEqual({
    done: 1,
  });
  expect(job.remove).toHaveBeenCalledOnce();
  expect(audit).toHaveBeenCalledTimes(2);
  expect(taken.retry).not.toHaveBeenCalled();
  expect(taken.remove).not.toHaveBeenCalled();
  await expect(
    caller(Role.EDITOR).failed({ queue, action: 'remove' })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  queues.mockReturnValue([{ name: 'chat-summarize', getFailed: read }]);
  await expect(
    caller().failed({ queue: 'chat-summarize', action: 'remove' })
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('starts given up stored work again, but never chat work, payment work or a schedule', async () => {
  registerCronJob({
    name: 'companion-contacts',
    pattern: '* * * * *',
    handler: vi.fn(),
  });
  const ctx = createMockCtx({
    session: {
      user: { id: 'staff', role: Role.SUPERADMIN },
      session: { id: 'browser', userId: 'staff' },
    },
  });
  const chain = {
    set: vi.fn(() => chain),
    from: vi.fn(() => chain),
    where: vi.fn(() => chain),
    orderBy: vi.fn(() => chain),
    limit: vi.fn(() => 'newest'),
    returning: vi.fn(async () => [{ id: 'a' }, { id: 'b' }]),
  };
  const update = vi.fn(() => chain);
  Object.assign(ctx.db as object, { update, select: vi.fn(() => chain) });
  const staff = jobQueueRouter.createCaller(ctx as unknown as Context);
  for (const name of [
    'chat-response-durable',
    'payments-reconcile-approvals',
    'companion-contacts',
  ])
    await expect(staff.retryStored({ queue: name })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  expect(update).not.toHaveBeenCalled();
  await expect(staff.retryStored({ queue: 'email' })).resolves.toEqual({
    done: 2,
  });
  expect(audit).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'queue.stored.retry',
      entityId: 'email',
    })
  );
  await expect(
    caller(Role.SUPPORT).retryStored({ queue: 'email' })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect((await caller().server()).rssMb).toBeGreaterThan(0);
  await expect(caller(Role.BILLING_MANAGER).server()).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(caller(Role.MODERATOR).stored()).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
});
