/**
 * Cron job registry — register recurring jobs, core handles
 * BullMQ repeatable jobs vs DB-queue fallback automatically.
 */
import { createLogger } from './logger';
import { createQueue, createWorker } from './queue';
import { getRequestRedis } from './redis';
import { and, eq, inArray, sql } from 'drizzle-orm';

const logger = createLogger('cron');

/**
 * Probe whether Redis is actually reachable (not merely configured).
 *
 * Uses the fail-fast request-profile connection and a bounded timeout so a
 * configured-but-unreachable Redis can't block `server.ts` startup. A plain
 * `REDIS_URL`-is-set check (or a BullMQ queue whose commands buffer forever)
 * would hang here instead.
 */
async function isRedisReachable(timeoutMs = 2000): Promise<boolean> {
  const redis = getRequestRedis();
  if (!redis) return false;
  const TIMED_OUT = Symbol('redis-ping-timeout');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ping = redis.ping();
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
      // Don't let the timer keep the event loop alive.
      if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    });
    const result = await Promise.race([ping, timeout]);
    return result === 'PONG';
  } catch (err: unknown) {
    logger.warn('Redis ping probe failed — falling back to DB queue cron', {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

interface CronJobDef {
  /** Unique job name (used as queue name) */
  name: string;
  /** Cron pattern (e.g. '0 3 * * *' for daily at 3 AM) */
  pattern: string;
  /** Job handler */
  handler: () => Promise<void>;
}

// Shared by the server process and the separately bundled routes, which ask isCronQueue().
const registry = globalThis as typeof globalThis & {
  __cronJobs?: CronJobDef[];
};
const cronJobs = (registry.__cronJobs ??= []);

/** Register a cron job. Call during server startup before `startCronScheduler()`. */
export function registerCronJob(def: CronJobDef): void {
  const known = cronJobs.findIndex((job) => job.name === def.name);
  if (known === -1) cronJobs.push(def);
  else cronJobs[known] = def;
}

/** A queue whose next run is scheduled here. Nobody may put its old rows back. */
export function isCronQueue(name: string): boolean {
  return cronJobs.some((job) => job.name === name);
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

/**
 * Start all registered cron jobs.
 * - If Redis is available: uses BullMQ repeatable jobs.
 * - If no Redis: falls back to DB-queue with re-enqueue pattern.
 */
export async function startCronScheduler(): Promise<void> {
  if (cronJobs.length === 0) return;

  // Probe whether Redis is actually reachable (bounded, fail-fast) — a merely
  // configured-but-unreachable Redis must not hang startup or the request path.
  const redisReachable = await isRedisReachable();

  if (redisReachable) {
    // Redis available — use BullMQ repeatable jobs
    for (const job of cronJobs) {
      const queue = createQueue(job.name);
      if (!queue) continue;

      await queue.add(
        'run',
        {},
        {
          repeat: { pattern: job.pattern },
        }
      );

      createWorker(job.name, async () => {
        await job.handler();
      });

      logger.info(`Cron job "${job.name}" scheduled (${job.pattern})`);
    }
  } else {
    // No Redis — fall back to DB queue
    try {
      const { startDbQueueWorker } = await import('./db-queue');

      for (const job of cronJobs) {
        startDbQueueWorker(
          job.name,
          async () => {
            await job.handler();
            // This run is still `processing`, so only a waiting row counts.
            await enqueueNext(job, ['pending']).catch((err: unknown) => {
              // The next poll seeds it.
              logger.error(`Failed to re-enqueue cron "${job.name}"`, {
                error: String(err),
              });
            });
          },
          60_000,
          () =>
            // A restart adds no second chain, and a run that failed for good does not end the
            // only one.
            enqueueNext(job, ['pending', 'processing']).catch(
              (err: unknown) => {
                logger.error(`Failed to seed cron "${job.name}"`, {
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            )
        );

        logger.info(
          `Cron job "${job.name}" scheduled via DB queue (${job.pattern})`
        );
      }
    } catch (err: unknown) {
      logger.error('Failed to start DB queue cron scheduler', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Adds the next run unless a row of this queue in one of these states exists. The lock makes
 * several servers and a row that was put back share one chain.
 */
async function enqueueNext(
  job: CronJobDef,
  states: ('pending' | 'processing')[]
): Promise<void> {
  const { enqueueTask } = await import('./db-queue');
  const { db } = await import('@/server/db');
  const { saasTaskQueue } = await import('@/server/db/schema/task-queue');
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'cron:' + job.name}, 0))`
    );
    const [existing] = await tx
      .select({ id: saasTaskQueue.id })
      .from(saasTaskQueue)
      .where(
        and(
          eq(saasTaskQueue.queue, job.name),
          inArray(saasTaskQueue.status, states)
        )
      )
      .limit(1);
    if (!existing)
      await enqueueTask(
        job.name,
        { action: 'run' },
        { runAfter: getNextCronRun(job.pattern), tx }
      );
  });
}

// ---------------------------------------------------------------------------
// Cron pattern → next run time
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

/** Values of one field: `*`, `5`, `1-59`, any of them with `/step`, and lists of these. */
function parseField(
  field: string,
  min: number,
  max: number
): Set<number> | null {
  const values = new Set<number>();
  for (const part of field.split(',')) {
    const match = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) return null;
    const [, from, to, every] = match;
    const step = Number(every ?? 1);
    const start = Number(from ?? min);
    // `5` is one value, but `5/15` counts from 5 to the end of the range.
    const end = Number(
      to ?? (from !== undefined && every === undefined ? from : max)
    );
    if (step < 1 || start < min || end > max || start > end) return null;
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

/**
 * Next run of a numeric five-field pattern (min hour dom month dow) in UTC. As in cron, a
 * restricted day of month and day of week match when either does. An unreadable pattern
 * runs again after a day. BullMQ has its own parser, this serves the DB-queue fallback.
 */
/** @internal Exported for testing only. */
export function getNextCronRun(pattern: string): Date {
  const now = Date.now();
  const fields = pattern.trim().split(/\s+/);
  const [minutes, hours, days, months, weekdays] = (
    [
      [0, 59],
      [0, 23],
      [1, 31],
      [1, 12],
      [0, 7],
    ] as const
  ).map(([min, max], at) => parseField(fields[at] ?? '', min, max));
  const fallback = new Date(now + DAY_MS);
  if (
    fields.length !== 5 ||
    !minutes ||
    !hours ||
    !days ||
    !months ||
    !weekdays
  )
    return fallback;
  if (weekdays.has(7)) weekdays.add(0);

  const onDay = (date: Date) => {
    const day = days.has(date.getUTCDate());
    const weekday = weekdays.has(date.getUTCDay());
    return (
      months.has(date.getUTCMonth() + 1) &&
      (fields[2] === '*' || fields[4] === '*' ? day && weekday : day || weekday)
    );
  };
  const next = new Date(now);
  next.setUTCSeconds(0, 0);
  next.setUTCMinutes(next.getUTCMinutes() + 1);
  // Four years reach every 29 February.
  const last = now + 4 * 366 * DAY_MS;
  while (next.getTime() < last) {
    if (!onDay(next)) next.setUTCHours(24, 0, 0, 0);
    else if (!hours.has(next.getUTCHours()))
      next.setUTCHours(next.getUTCHours() + 1, 0, 0, 0);
    else if (!minutes.has(next.getUTCMinutes()))
      next.setUTCMinutes(next.getUTCMinutes() + 1);
    else return next;
  }
  return fallback;
}
