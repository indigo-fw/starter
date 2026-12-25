import {
  type DbTaskContext,
  createTaskLease,
  ownedTaskCondition,
  taskClock,
  taskLeaseDeadline,
} from './db-task-lease';
import { registerMemoryStat } from './memory-stats';
import { and, asc, desc, eq, isNull, lte, sql } from 'drizzle-orm';

import { createLogger } from '@/core/lib/infra/logger';
import { getScope, withScopeAsync } from '@/core/lib/infra/scope';
import { db } from '@/server/db';
import { saasTaskQueue } from '@/server/db/schema/task-queue';

const log = createLogger('db-queue');

export type QueueDbClient =
  typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

type TaskHandler = (
  payload: unknown,
  context: DbTaskContext
) => Promise<unknown>;

/** Exponential backoff: 30s, 2min, 10min */
function getBackoff(attempts: number): number {
  const delays = [30_000, 120_000, 600_000];
  return delays[Math.min(attempts, delays.length - 1)] ?? 600_000;
}

/** Enqueue a task into the DB queue */
export async function enqueueTask(
  queue: string,
  payload: unknown,
  opts?: {
    priority?: number;
    maxAttempts?: number;
    runAfter?: Date;
    tx?: QueueDbClient;
  }
): Promise<string> {
  const id = crypto.randomUUID();
  await (opts?.tx ?? db).insert(saasTaskQueue).values({
    id,
    queue,
    payload,
    scope: getScope(),
    priority: opts?.priority ?? 0,
    maxAttempts: opts?.maxAttempts ?? 3,
    runAfter: opts?.runAfter ?? new Date(),
  });
  return id;
}

/**
 * Enqueue a task whose payload `id` names what it is about, unless the queue already
 * holds that id in any state. Finished tasks are cleaned up after a week, so a caller
 * that scans must look back a shorter time than that.
 */
export async function enqueueTaskOnce(
  queue: string,
  id: string,
  payload: Record<string, unknown>,
  opts: { maxAttempts?: number; runAfter?: Date; tx?: QueueDbClient } = {}
): Promise<boolean> {
  const { tx, ...rest } = opts;
  const run = async (client: QueueDbClient) => {
    // Two processes scan at the same time. The second one waits and then sees the row.
    await client.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${queue + ':' + id}, 0))`
    );
    const [known] = await client
      .select({ id: saasTaskQueue.id })
      .from(saasTaskQueue)
      .where(
        and(
          eq(saasTaskQueue.queue, queue),
          sql`md5(${saasTaskQueue.payload}->>'id') = md5(${id})`,
          sql`${saasTaskQueue.payload}->>'id' = ${id}`
        )
      )
      .limit(1);
    if (known) return false;
    await enqueueTask(queue, { ...payload, id }, { ...rest, tx: client });
    return true;
  };
  return tx ? run(tx) : db.transaction(run);
}

/** Poll for pending tasks and process them. Returns number processed. */
export async function pollAndProcess(
  queue: string,
  handler: TaskHandler,
  batchSize = 5
): Promise<number> {
  // A handler that took the process down leaves its task `processing` with an
  // expired lock; nothing else revisits it (the boot-time sweep in server.ts
  // only runs once per deploy). Sweep per poll — the stale index makes the
  // empty case a no-op.
  await recoverStaleTasks(queue);

  // SELECT pending tasks ready to run, ordered by priority DESC, createdAt ASC
  const tasks = await db
    .select()
    .from(saasTaskQueue)
    .where(
      and(
        eq(saasTaskQueue.queue, queue),
        eq(saasTaskQueue.status, 'pending'),
        lte(saasTaskQueue.runAfter, taskClock)
      )
    )
    .orderBy(desc(saasTaskQueue.priority), asc(saasTaskQueue.createdAt))
    .limit(batchSize);

  let processed = 0;

  for (const task of tasks) {
    // Lock the task (optimistic: only update if still pending)
    const lockToken = crypto.randomUUID();
    const claimStartedAt = Date.now();
    const [locked] = await db
      .update(saasTaskQueue)
      .set({
        status: 'processing',
        lockedUntil: taskLeaseDeadline,
        lockToken,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(saasTaskQueue.id, task.id),
          eq(saasTaskQueue.status, 'pending'),
          lte(saasTaskQueue.runAfter, taskClock)
        )
      )
      .returning();

    if (!locked) continue; // Another worker grabbed it

    const lease = createTaskLease(task.id, lockToken, claimStartedAt);
    try {
      lease.context.signal.throwIfAborted();
      // The task runs in the brand scope it was queued from.
      const result = await withScopeAsync(task.scope ?? null, () =>
        handler(task.payload, lease.context)
      );
      await lease.stop();
      if (lease.context.signal.aborted) continue;
      const [completed] = await db
        .update(saasTaskQueue)
        .set({
          status: 'completed',
          result: result as Record<string, unknown> | null,
          // A retry that succeeds must not keep advertising the earlier failure.
          lastError: null,
          lockedUntil: null,
          lockToken: null,
          updatedAt: new Date(),
        })
        .where(ownedTaskCondition(task.id, lockToken))
        .returning({ id: saasTaskQueue.id });
      if (completed) processed++;
    } catch (err) {
      await lease.stop();
      if (lease.context.signal.aborted) continue;
      const attempts = locked.attempts + 1;
      const isDead = attempts >= locked.maxAttempts;
      const backoff = getBackoff(attempts);

      await db
        .update(saasTaskQueue)
        .set({
          status: isDead ? 'dead' : 'pending',
          attempts,
          lastError: err instanceof Error ? err.message : String(err),
          lockedUntil: null,
          lockToken: null,
          runAfter: isDead ? locked.runAfter : new Date(Date.now() + backoff),
          updatedAt: new Date(),
        })
        .where(ownedTaskCondition(task.id, lockToken));

      log.error('Task failed', {
        taskId: task.id,
        queue,
        attempts,
        isDead,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      await lease.stop();
    }
  }

  return processed;
}

const workerStops = new Set<() => Promise<void>>();
registerMemoryStat('db-queue-workers', () => workerStops.size);

/** Stop polling and await active handlers before the application exits. */
export async function stopAllDbQueueWorkers(): Promise<void> {
  await Promise.all([...workerStops].map((stop) => stop()));
}

/** Start a polling worker. Returns an awaitable stop function. */
export function startDbQueueWorker(
  queue: string,
  handler: TaskHandler,
  intervalMs = 5000,
  beforePoll?: () => Promise<void>
): { stop: () => Promise<void> } {
  let running = true;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  async function poll() {
    try {
      await beforePoll?.();
      await pollAndProcess(queue, handler);
    } catch (err) {
      log.error('DB queue poll error', { queue, error: String(err) });
    }
  }
  function run() {
    if (!running) return;
    inFlight = poll().finally(() => {
      inFlight = null;
      if (running) timeoutId = setTimeout(run, intervalMs);
    });
  }
  async function stop() {
    running = false;
    if (timeoutId) clearTimeout(timeoutId);
    try {
      await inFlight;
    } finally {
      workerStops.delete(stop);
    }
  }
  workerStops.add(stop);
  run();
  log.info(
    `DB queue worker started for "${queue}" (interval: ${intervalMs}ms)`
  );
  return { stop };
}
/**
 * Recover stale tasks (processing but lock expired), optionally for one queue.
 * Counts as a failed attempt so a handler that crashes the process every time
 * dead-letters instead of retrying forever.
 */
export async function recoverStaleTasks(queue?: string): Promise<number> {
  const stale = await db
    .select({
      id: saasTaskQueue.id,
      attempts: saasTaskQueue.attempts,
      maxAttempts: saasTaskQueue.maxAttempts,
      lockToken: saasTaskQueue.lockToken,
    })
    .from(saasTaskQueue)
    .where(
      and(
        eq(saasTaskQueue.status, 'processing'),
        lte(saasTaskQueue.lockedUntil, taskClock),
        ...(queue ? [eq(saasTaskQueue.queue, queue)] : [])
      )
    )
    .limit(100);

  let recovered = 0;
  for (const task of stale) {
    const attempts = task.attempts + 1;
    const isDead = attempts >= task.maxAttempts;

    const [updated] = await db
      .update(saasTaskQueue)
      .set({
        status: isDead ? 'dead' : 'pending',
        attempts,
        lockedUntil: null,
        lockToken: null,
        lastError: 'Recovered from stale processing state',
        runAfter: isDead
          ? undefined
          : new Date(Date.now() + getBackoff(attempts)),
        updatedAt: new Date(),
      })
      // Recheck expiry and owner after selection; a live heartbeat may have won.
      .where(
        and(
          eq(saasTaskQueue.id, task.id),
          eq(saasTaskQueue.status, 'processing'),
          lte(saasTaskQueue.lockedUntil, taskClock),
          task.lockToken === null
            ? isNull(saasTaskQueue.lockToken)
            : eq(saasTaskQueue.lockToken, task.lockToken)
        )
      )
      .returning({ id: saasTaskQueue.id });
    if (updated) recovered++;
  }

  if (recovered > 0) {
    log.info(`Recovered ${recovered} stale tasks`);
  }
  return recovered;
}
