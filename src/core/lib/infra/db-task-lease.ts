import { TRPCError } from '@trpc/server';
import { and, eq, gt, sql } from 'drizzle-orm';

import { createLogger } from '@/core/lib/infra/logger';
import { db } from '@/server/db';
import { saasTaskQueue } from '@/server/db/schema/task-queue';

const log = createLogger('db-task-lease');
export const TASK_LEASE_MS = 5 * 60_000;
const HEARTBEAT_MS = 60_000;
export const taskClock = sql`timezone('UTC', clock_timestamp())`;
export const taskLeaseDeadline = sql`${taskClock} + interval '5 minutes'`;

export interface DbTaskContext {
  taskId: string;
  lockToken: string;
  signal: AbortSignal;
  /** Check before external work; domain writes still need their own atomic fence. */
  assertActive: () => Promise<void>;
}

export function ownedTaskCondition(id: string, token: string) {
  return and(
    eq(saasTaskQueue.id, id),
    eq(saasTaskQueue.status, 'processing'),
    eq(saasTaskQueue.lockToken, token),
    gt(saasTaskQueue.lockedUntil, taskClock)
  );
}

export function createTaskLease(
  id: string,
  token: string,
  claimStartedAt: number
) {
  const controller = new AbortController();
  let stopped = false;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  const lose = () => {
    clearTimeout(heartbeat);
    clearTimeout(expiry);
    controller.abort(
      new TRPCError({
        code: 'CONFLICT',
        message: 'Task execution lease was lost',
      })
    );
  };
  function armExpiry(startedAt: number) {
    clearTimeout(expiry);
    // Query latency cannot extend our local permission past the database lease.
    const remaining = startedAt + TASK_LEASE_MS - Date.now();
    if (remaining <= 0) {
      lose();
      return;
    }
    expiry = setTimeout(lose, remaining);
    expiry.unref?.();
  }
  async function renew() {
    const startedAt = Date.now();
    try {
      const [row] = await db
        .update(saasTaskQueue)
        .set({ lockedUntil: taskLeaseDeadline, updatedAt: taskClock })
        .where(ownedTaskCondition(id, token))
        .returning({ id: saasTaskQueue.id });
      if (!row) lose();
      else if (!stopped && !controller.signal.aborted) armExpiry(startedAt);
    } catch {
      lose();
      log.warn('Task lease renewal failed', { taskId: id });
    }
  }
  function schedule() {
    if (stopped || controller.signal.aborted) return;
    heartbeat = setTimeout(() => {
      if (stopped || controller.signal.aborted) return;
      inFlight = renew().finally(() => {
        inFlight = undefined;
        schedule();
      });
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
  }
  armExpiry(claimStartedAt);
  schedule();
  const context: DbTaskContext = {
    taskId: id,
    lockToken: token,
    signal: controller.signal,
    async assertActive() {
      controller.signal.throwIfAborted();
      try {
        const [row] = await db
          .select({ id: saasTaskQueue.id })
          .from(saasTaskQueue)
          .where(ownedTaskCondition(id, token))
          .limit(1);
        if (!row) lose();
      } catch {
        lose();
      }
      controller.signal.throwIfAborted();
    },
  };
  return {
    context,
    async stop() {
      stopped = true;
      clearTimeout(heartbeat);
      clearTimeout(expiry);
      await inFlight;
    },
  };
}
