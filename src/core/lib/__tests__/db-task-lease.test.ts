// @vitest-environment node
import { TASK_LEASE_MS, createTaskLease } from '../infra/db-task-lease';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ renew: vi.fn(), read: vi.fn() }));
vi.mock('@/server/db', () => ({
  db: {
    update: () => ({
      set: () => ({ where: () => ({ returning: state.renew }) }),
    }),
    select: () => ({ from: () => ({ where: () => ({ limit: state.read }) }) }),
  },
}));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-21T12:00:00Z'));
  state.renew.mockReset().mockResolvedValue([{ id: 'task' }]);
  state.read.mockReset().mockResolvedValue([{ id: 'task' }]);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('DB task lease lifecycle', () => {
  it('renews long-running handlers beyond the initial five minutes and stops all timers', async () => {
    const lease = createTaskLease('task', 'owner', Date.now());
    await vi.advanceTimersByTimeAsync(TASK_LEASE_MS * 3);
    expect(state.renew).toHaveBeenCalledTimes(15);
    expect(lease.context.signal.aborted).toBe(false);
    await lease.context.assertActive();
    await lease.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(TASK_LEASE_MS);
    expect(state.renew).toHaveBeenCalledTimes(15);
  });

  it.each(['replaced', 'database unavailable'])(
    'aborts and never renews again after %s',
    async (kind) => {
      if (kind === 'replaced') state.renew.mockResolvedValue([]);
      else
        state.renew.mockRejectedValue(new Error('synthetic database failure'));
      const lease = createTaskLease('task', 'owner', Date.now());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lease.context.signal.aborted).toBe(true);
      await expect(lease.context.assertActive()).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      expect(state.read).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(TASK_LEASE_MS);
      expect(state.renew).toHaveBeenCalledTimes(1);
      await lease.stop();
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it('expires locally even when the renewal query never returns in time', async () => {
    let resolve: ((rows: { id: string }[]) => void) | undefined;
    state.renew.mockImplementation(
      () =>
        new Promise<{ id: string }[]>((r) => {
          resolve = r;
        })
    );
    const lease = createTaskLease('task', 'owner', Date.now());
    await vi.advanceTimersByTimeAsync(TASK_LEASE_MS);
    expect(lease.context.signal.aborted).toBe(true);
    resolve?.([{ id: 'task' }]);
    await lease.stop();
    expect(lease.context.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not grant a full lease again after a delayed claim acknowledgement', async () => {
    const lease = createTaskLease('task', 'owner', Date.now() - TASK_LEASE_MS);
    expect(lease.context.signal.aborted).toBe(true);
    await lease.stop();
    expect(state.renew).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for an in-flight heartbeat and cannot restart after stop', async () => {
    let resolve: ((rows: { id: string }[]) => void) | undefined;
    state.renew.mockImplementation(
      () =>
        new Promise<{ id: string }[]>((r) => {
          resolve = r;
        })
    );
    const lease = createTaskLease('task', 'owner', Date.now());
    await vi.advanceTimersByTimeAsync(60_000);
    let stopped = false;
    const stopping = lease.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    resolve?.([{ id: 'task' }]);
    await stopping;
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['replaced', 'database unavailable'])(
    'checks current ownership before new work: %s',
    async (kind) => {
      if (kind === 'replaced') state.read.mockResolvedValue([]);
      else state.read.mockRejectedValue(new Error('synthetic read failure'));
      const lease = createTaskLease('task', 'owner', Date.now());
      await expect(lease.context.assertActive()).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      expect(lease.context.signal.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(TASK_LEASE_MS);
      expect(state.renew).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      await lease.stop();
    }
  );
});
