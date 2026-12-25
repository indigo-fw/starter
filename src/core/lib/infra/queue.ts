import { type Processor, Queue, Worker } from 'bullmq';

import { createLogger, wasLogged } from '@/core/lib/infra/logger';
import {
  disconnectAll,
  getProducerRedis,
  getRedis,
} from '@/core/lib/infra/redis';
import { getScope, withScopeAsync } from '@/core/lib/infra/scope';

/** Reserved job-data key carrying the request scope through Redis. */
export const JOB_SCOPE_KEY = '__indigoScope';

export function withJobScope(data: unknown): unknown {
  return encodeJobData(data, getScope());
}

function encodeJobData(data: unknown, scope: string | null): unknown {
  if (
    typeof data === 'object' &&
    data !== null &&
    'toJSON' in data &&
    typeof data.toJSON === 'function'
  ) {
    // Resolve custom serializers before assigning the internal marker.
    const encoded: unknown = JSON.parse(JSON.stringify(data));
    return encodeJobData(encoded, scope);
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    // Existing object jobs retain their wire format. Non-record values need
    // an envelope because JSON drops named properties attached to arrays.
    return scope
      ? { [JOB_SCOPE_KEY]: { version: 1, scope }, value: data }
      : data;
  }
  const record = data as Record<string, unknown>;
  if (!scope && !Object.hasOwn(record, JOB_SCOPE_KEY)) return data;
  const copy = { ...record };
  if (scope) copy[JOB_SCOPE_KEY] = scope;
  else delete copy[JOB_SCOPE_KEY];
  return copy;
}

export function takeJobScope(data: unknown): {
  scope: string | null;
  data: unknown;
} {
  if (typeof data !== 'object' || data === null || Array.isArray(data))
    return { scope: null, data };
  const { [JOB_SCOPE_KEY]: scope, ...rest } = data as Record<string, unknown>;
  if (!Object.hasOwn(data, JOB_SCOPE_KEY)) return { scope: null, data };
  if (typeof scope === 'object' && scope !== null) {
    if (
      Object.keys(scope).length !== 2 ||
      !Object.hasOwn(scope, 'version') ||
      !Object.hasOwn(scope, 'scope') ||
      !('version' in scope) ||
      scope.version !== 1 ||
      !('scope' in scope) ||
      typeof scope.scope !== 'string' ||
      !scope.scope ||
      Object.keys(rest).some((k) => k !== 'value')
    )
      throw new Error('Invalid scoped job envelope');
    return { scope: scope.scope, data: rest.value };
  }
  if (scope !== undefined && (typeof scope !== 'string' || !scope))
    throw new Error('Invalid job scope');
  return { scope: scope ?? null, data: rest };
}

const log = createLogger('queue');

/**
 * BullMQ key prefix. Override with BULLMQ_PREFIX to isolate queues sharing one
 * Redis instance (e.g. a test server or a worktree slot next to the main dev
 * server — otherwise both consume each other's jobs).
 */
export const BULLMQ_PREFIX = process.env.BULLMQ_PREFIX || 'bull';

/**
 * Queue-wide defaults. Without `removeOnComplete`/`removeOnFail`, BullMQ keeps
 * every finished job forever and Redis grows without bound in production —
 * keep the last N for inspection only. Per-job options (e.g. the email retry
 * policy) override these on `queue.add()`.
 */
const DEFAULT_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 1000 },
  removeOnComplete: { count: 1000 },
  removeOnFail: { count: 5000 },
};

// The custom server, instrumentation and dashboard import separate copies.
const key = Symbol.for('indigo.bullmq.registries');
type Registry = { queues: Queue[]; workers: Worker[] };
type Runtime = typeof globalThis & { [key]?: Map<string, Registry> };
const registries = ((globalThis as Runtime)[key] ??= new Map<
  string,
  Registry
>());
const { queues, workers } = registries.get(BULLMQ_PREFIX) ?? {
  queues: [] as Queue[],
  workers: [] as Worker[],
};
registries.set(BULLMQ_PREFIX, { queues, workers });

/**
 * Create a BullMQ queue (job producer).
 *
 * Producers ride the request path (signup email, webhook dispatch), so they
 * use the bounded-retry producer connection: with Redis down, `queue.add()`
 * rejects in bounded time instead of buffering forever like the worker
 * profile. `getRedis()` stays the "is Redis configured" probe so installs
 * without REDIS_URL never open a producer socket (and test doubles that stub
 * only `getRedis` keep working).
 */
export function createQueue(name: string): Queue | null {
  if (!getRedis()) return null;
  const existing = queues.find((q) => q.name === name);
  if (existing) return existing;
  const conn = getProducerRedis();
  if (!conn) return null;

  const queue = new Queue(name, {
    connection: conn,
    prefix: BULLMQ_PREFIX,
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
  // A job keeps the brand scope of the request that queued it; the worker
  // restores it before the processor runs and never sees the marker.
  const add = queue.add.bind(queue) as (
    ...args: Parameters<Queue['add']>
  ) => ReturnType<Queue['add']>;
  queue.add = ((jobName, data, opts) =>
    add(jobName, withJobScope(data), opts)) as Queue['add'];
  const addBulk = queue.addBulk.bind(queue);
  queue.addBulk = (jobs) =>
    addBulk(jobs.map((job) => ({ ...job, data: withJobScope(job.data) })));
  const schedule = queue.upsertJobScheduler?.bind(queue);
  if (schedule)
    queue.upsertJobScheduler = (id, repeat, template) => {
      const data = template?.data ?? {};
      const encoded = withJobScope(data);
      return schedule(
        id,
        repeat,
        encoded === data ? template : { ...template, data: encoded }
      );
    };
  queues.push(queue);
  return queue;
}

/**
 * Reuse the already-created queue for `name`, creating one on first use.
 * For call sites that enqueue ad hoc (queue-adapter): a fresh `Queue` per
 * enqueue would leak instances into `queues` and skip the shared prefix and
 * job defaults, so the consumer never sees the job under a custom prefix.
 */
export function getOrCreateQueue(name: string): Queue | null {
  return createQueue(name);
}

/** Create a BullMQ worker with shared Redis connection */
export function createWorker(
  name: string,
  processor: Processor,
  concurrency?: number,
  opts?: { limiter?: { max: number; duration: number } }
): Worker | null {
  const conn = getRedis();
  if (!conn) return null;

  const scoped: Processor = (job, token, signal) => {
    const { scope, data } = takeJobScope(job.data);
    job.data = data;
    // A processor can checkpoint a retry inside a different request scope.
    // BullMQ assigns job.data synchronously before writing the supplied value.
    const save = job.updateData?.bind(job);
    if (save)
      job.updateData = (next: unknown) => {
        const encoded = encodeJobData(next, scope);
        const visible = takeJobScope(encoded).data;
        try {
          return save(encoded);
        } finally {
          job.data = visible;
        }
      };
    return withScopeAsync(scope, () =>
      Promise.resolve(processor(job, token, signal))
    );
  };
  const worker = new Worker(name, scoped, {
    connection: conn,
    prefix: BULLMQ_PREFIX,
    concurrency: concurrency ?? 1,
    limiter: opts?.limiter,
  });

  worker.on('failed', (job, err) => {
    // Catch-all for handlers that don't log their own failure. When the handler
    // already did (with ids this layer can't see) logging again would double
    // every failure — keep a debug breadcrumb so jobId↔queue stays recoverable.
    if (wasLogged(err)) {
      log.debug('Job failed (logged by handler)', {
        queue: name,
        jobId: job?.id,
      });
      return;
    }
    log.error('Job failed', {
      queue: name,
      jobId: job?.id,
      jobName: job?.name,
      attempt: job?.attemptsMade,
      error: err.message,
    });
  });

  worker.on('error', (err) => {
    // Connection-level errors (Redis blips). BullMQ reconnects itself; an
    // unhandled 'error' event would otherwise crash the process.
    log.warn('Worker error', { queue: name, error: err.message });
  });

  workers.push(worker);
  return worker;
}

/** Get all registered queues (for monitoring) */
export function getQueues(): Queue[] {
  return queues;
}

function logCloseFailures(
  kind: 'worker' | 'queue',
  names: string[],
  results: PromiseSettledResult<void>[]
): void {
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      log.warn(`Failed to close ${kind}`, {
        name: names[i],
        error: r.reason instanceof Error ? r.reason.message : String(r.reason),
      });
    }
  });
}

/**
 * Gracefully shutdown all workers and queues. Every close is attempted even
 * when one rejects: with `Promise.all` a single failing `worker.close()` would
 * skip the remaining workers and `disconnectAll()`, leaving in-flight jobs to
 * be killed by the force-exit timer instead of being drained.
 */
export async function shutdownAllWorkers(): Promise<void> {
  const { stopAllDbQueueWorkers } = await import('./db-queue');
  await stopAllDbQueueWorkers();
  logCloseFailures(
    'worker',
    workers.map((w) => w.name),
    await Promise.allSettled(workers.map((w) => w.close()))
  );
  logCloseFailures(
    'queue',
    queues.map((q) => q.name),
    await Promise.allSettled(queues.map((q) => q.close()))
  );
  workers.length = 0;
  queues.length = 0;
  await disconnectAll();
}
