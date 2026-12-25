import { TRPCError } from '@trpc/server';
import type { EventEmitter } from 'node:events';

export const WorkerGroup = {
  ALL: 'all',
  GENERATION: 'generation',
  BACKGROUND: 'background',
} as const;
export type ModuleWorkerGroup =
  typeof WorkerGroup.GENERATION | typeof WorkerGroup.BACKGROUND;
export type ModuleWorkerSelection =
  typeof WorkerGroup.ALL | typeof WorkerGroup.GENERATION;
export interface ModuleWorkerDefinition {
  moduleId: string;
  name: string;
  group: ModuleWorkerGroup;
}

/** Refuse unsupported or empty generation profiles before importing any worker. */
export function assertModuleWorkerSelection(
  selection: unknown,
  workers: readonly ModuleWorkerDefinition[]
): asserts selection is ModuleWorkerSelection {
  if (selection !== WorkerGroup.ALL && selection !== WorkerGroup.GENERATION)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Unknown module worker selection',
    });
  if (
    workers.some(
      (worker) =>
        worker.group !== WorkerGroup.GENERATION &&
        worker.group !== WorkerGroup.BACKGROUND
    )
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Invalid module worker group',
    });
  if (
    selection === WorkerGroup.GENERATION &&
    !workers.some((worker) => worker.group === WorkerGroup.GENERATION)
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Generation server role requires an installed generation worker',
    });
}

export function shouldStartModuleWorker(
  selection: ModuleWorkerSelection,
  group: ModuleWorkerGroup
): boolean {
  if (selection !== WorkerGroup.ALL && selection !== WorkerGroup.GENERATION)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Unknown module worker selection',
    });
  if (group !== WorkerGroup.GENERATION && group !== WorkerGroup.BACKGROUND)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Invalid module worker group',
    });
  return selection === WorkerGroup.ALL || group === WorkerGroup.GENERATION;
}

export function assertGenerationRedisUrl(
  value: unknown
): asserts value is string {
  let valid = false;
  if (typeof value === 'string' && value.length <= 8192) {
    try {
      const url = new URL(value);
      valid = ['redis:', 'rediss:'].includes(url.protocol) && !!url.hostname;
    } catch {
      /* Refuse malformed configuration without logging credentials. */
    }
  }
  if (!valid)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Generation server role requires a valid REDIS_URL',
    });
}
export interface WorkerRedisProbe extends Pick<EventEmitter, 'once' | 'off'> {
  readonly status: string;
  ping(): Promise<unknown>;
  eval(
    script: string,
    keyCount: number,
    key: string,
    value: string
  ): Promise<unknown>;
}

/** Check PONG and the negative LREM used by BullMQ to finish an active job, with one bounded probe and no buffered commands. */
export async function requireWorkerRedisReady(
  client: WorkerRedisProbe | null,
  timeoutMs = 3000
): Promise<void> {
  if (
    !client ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 30000
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Generation Redis readiness is unavailable',
    });
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let probing = false;
    let completion = false;
    const finish = (success: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.off('ready', ready);
      client.off('error', failed);
      client.off('end', failed);
      if (success) resolve();
      else
        reject(
          new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: completion
              ? 'BullMQ Redis completion probe failed'
              : 'Generation Redis readiness probe failed',
          })
        );
    };
    const failed = () => finish(false);
    const ready = () => {
      if (settled || probing) return;
      probing = true;
      void Promise.resolve()
        .then(async () => {
          if (settled || (await client.ping()) !== 'PONG') return failed();
          if (settled) return;
          completion = true;
          // An atomic absence check prevents even a key collision from modifying data.
          const result = await client.eval(
            "if redis.call('EXISTS', KEYS[1]) ~= 0 then return -1 end return redis.call('LREM', KEYS[1], -1, ARGV[1])",
            1,
            `${process.env.BULLMQ_PREFIX || 'bull'}:probe:${crypto.randomUUID()}`,
            'fixture'
          );
          finish(result === 0);
        })
        .catch(failed);
    };
    const timer = setTimeout(failed, timeoutMs);
    client.once('ready', ready);
    client.once('error', failed);
    client.once('end', failed);
    if (client.status === 'ready') ready();
    else if (client.status === 'end') failed();
  });
}
