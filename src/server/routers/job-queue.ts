import { createTRPCRouter, sectionProcedure } from '../trpc';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { MAX_PAGE } from '@/core/crud/router-schemas';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import { logAudit } from '@/core/lib/infra/audit';
import { isCronQueue } from '@/core/lib/infra/cron';
import { getMemorySnapshot } from '@/core/lib/infra/memory-stats';
import { getQueues } from '@/core/lib/infra/queue';
import { getScope } from '@/core/lib/infra/scope';
import { isSuperAdmin } from '@/core/policy';
import { saasTaskQueue } from '@/server/db/schema/task-queue';

// BullMQ queues cover the whole installation. Never return job input or
// provider diagnostics, even for privileged users (mail links, webhook keys).
const settingsProcedure = sectionProcedure('settings')
  .meta({ mcp: false })
  .use(async ({ ctx, next }) => {
    const browser = ctx.session.session;
    if (
      !browser?.id ||
      browser.userId !== ctx.session.user.id ||
      isImpersonation(browser) ||
      ctx.headers.has('authorization') ||
      ctx.headers.has('x-api-key') ||
      ((ctx.site || getScope() !== null) &&
        !isSuperAdmin(ctx.session.user.role))
    ) {
      throw new TRPCError({ code: 'FORBIDDEN' });
    }
    const result = await next();
    if (!result.ok && result.error.code === 'INTERNAL_SERVER_ERROR') {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Queue unavailable',
      });
    }
    return result;
  });

// Match the dedicated chat queue's restrictions on this second access path.
function visibleQueues(role: string | undefined) {
  return getQueues().filter(
    (queue) => !queue.name.startsWith('chat-') || isSuperAdmin(role)
  );
}

// Chat and payment work keeps money or a member's request open: its own recovery decides what may
// run again. A schedule always has its next run stored, so an old run would start a second chain.
const ownRecovery = (queue: string) =>
  /^(chat|payment)/.test(queue) || isCronQueue(queue);

export const jobQueueRouter = createTRPCRouter({
  /** The server process that answers. Other processes have their own numbers. */
  server: settingsProcedure.query(() => {
    const { counters, ...memory } = getMemorySnapshot();
    return { ...memory, counters, uptimeSeconds: Math.round(process.uptime()) };
  }),

  /** Work stored in the database: every schedule, and all jobs when Redis is not used. */
  stored: settingsProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.execute<{
      queue: string;
      waiting: number;
      late: number;
      running: number;
      dead: number;
      done: number;
      next: string | null;
      last: string | null;
    }>(sql`
      SELECT queue, count(*) FILTER (WHERE status = 'pending')::int waiting,
        count(*) FILTER (WHERE status = 'pending' AND run_after < (now() AT TIME ZONE 'UTC') - interval '15 minutes')::int late,
        count(*) FILTER (WHERE status = 'processing')::int running,
        count(*) FILTER (WHERE status = 'dead')::int dead,
        count(*) FILTER (WHERE status = 'completed')::int done,
        to_char(min(run_after) FILTER (WHERE status = 'pending'), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') next,
        to_char(max(updated_at) FILTER (WHERE status = 'completed'), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') last
      FROM ${saasTaskQueue} GROUP BY queue ORDER BY dead DESC, late DESC, queue LIMIT 200`);
    const all = isSuperAdmin(ctx.session.user.role);
    return rows
      .filter((row) => all || !row.queue.startsWith('chat'))
      .map((row) => ({ ...row, canRetry: !ownRecovery(row.queue) }));
  }),

  /** Starts the given up tasks of one stored queue again, newest first and at most 200. */
  retryStored: settingsProcedure
    .input(z.strictObject({ queue: z.string().min(1).max(100) }))
    .mutation(async ({ input, ctx }) => {
      if (ownRecovery(input.queue))
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'This work has its own recovery.',
        });
      const dead = and(
        eq(saasTaskQueue.queue, input.queue),
        eq(saasTaskQueue.status, 'dead')
      );
      const done = await ctx.db
        .update(saasTaskQueue)
        .set({
          status: 'pending',
          attempts: 0,
          runAfter: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            dead,
            sql`${saasTaskQueue.id} IN ${ctx.db
              .select({ id: saasTaskQueue.id })
              .from(saasTaskQueue)
              .where(dead)
              .orderBy(desc(saasTaskQueue.createdAt))
              .limit(200)}`
          )
        )
        .returning({ id: saasTaskQueue.id });
      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'queue.stored.retry',
        entityType: 'queue',
        entityId: input.queue,
        metadata: { jobs: done.length },
      });
      return { done: done.length };
    }),

  /** Get job counts for all queues */
  stats: settingsProcedure.query(async ({ ctx }) => {
    const queues = visibleQueues(ctx.session.user.role);
    const stats: Record<
      string,
      {
        waiting: number;
        active: number;
        completed: number;
        failed: number;
        delayed: number;
      }
    > = {};

    for (const queue of queues) {
      const counts = await queue.getJobCounts(
        'waiting',
        'active',
        'completed',
        'failed',
        'delayed'
      );
      stats[queue.name] = {
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        completed: counts.completed ?? 0,
        failed: counts.failed ?? 0,
        delayed: counts.delayed ?? 0,
      };
    }

    return stats;
  }),

  /** List jobs for a specific queue + status */
  list: settingsProcedure
    .input(
      z.object({
        queue: z.string().min(1).max(100),
        status: z.enum(['waiting', 'active', 'completed', 'failed', 'delayed']),
        page: z.number().int().min(1).max(MAX_PAGE).default(1),
        pageSize: z.number().int().min(1).max(50).default(20),
      })
    )
    .query(async ({ input, ctx }) => {
      const queues = visibleQueues(ctx.session.user.role);
      const queue = queues.find((q) => q.name === input.queue);
      if (!queue) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Queue not found' });
      }

      const start = (input.page - 1) * input.pageSize;
      const end = start + input.pageSize - 1;

      let jobs;
      switch (input.status) {
        case 'waiting':
          jobs = await queue.getWaiting(start, end);
          break;
        case 'active':
          jobs = await queue.getActive(start, end);
          break;
        case 'completed':
          jobs = await queue.getCompleted(start, end);
          break;
        case 'failed':
          jobs = await queue.getFailed(start, end);
          break;
        case 'delayed':
          jobs = await queue.getDelayed(start, end);
          break;
      }

      return jobs.map((job) => ({
        id: job.id,
        name: job.name,
        timestamp: job.timestamp,
        processedOn: job.processedOn ?? null,
        finishedOn: job.finishedOn ?? null,
        failedReason: job.failedReason ? 'Job failed' : null,
        attemptsMade: job.attemptsMade,
      }));
    }),

  /** Retry a failed job */
  retry: settingsProcedure
    .input(
      z.object({
        queue: z.string().min(1).max(100),
        jobId: z.string().min(1).max(100),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const queues = visibleQueues(ctx.session.user.role);
      const queue = queues.find((q) => q.name === input.queue);
      if (!queue) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Queue not found' });
      }

      const job = await queue.getJob(input.jobId);
      if (!job || job.id !== input.jobId) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Job not found' });
      }

      if (!(await job.isFailed()))
        throw new TRPCError({ code: 'CONFLICT', message: 'Job state changed' });
      await job.retry('failed');
      return { success: true };
    }),

  /** Every failed job of one queue, oldest first and at most 200 in one go. */
  failed: settingsProcedure
    .input(
      z.strictObject({
        queue: z.string().min(1).max(100),
        action: z.enum(['retry', 'remove']),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const queue = visibleQueues(ctx.session.user.role).find(
        (q) => q.name === input.queue
      );
      if (!queue)
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Queue not found' });
      let done = 0;
      for (const job of await queue.getJobs(['failed'], 0, 199, true)) {
        // Another browser or worker may have taken the job in the meantime.
        if (!(await job.isFailed())) continue;
        if (input.action === 'retry') await job.retry('failed');
        else await job.remove();
        done++;
      }
      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'queue.failed.' + input.action,
        entityType: 'queue',
        entityId: input.queue,
        metadata: { jobs: done },
      });
      return { done };
    }),

  /** Remove a job */
  remove: settingsProcedure
    .input(
      z.object({
        queue: z.string().min(1).max(100),
        jobId: z.string().min(1).max(100),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const queues = visibleQueues(ctx.session.user.role);
      const queue = queues.find((q) => q.name === input.queue);
      if (!queue) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Queue not found' });
      }

      const job = await queue.getJob(input.jobId);
      if (!job || job.id !== input.jobId) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Job not found' });
      }

      await job.remove();
      return { success: true };
    }),
});
