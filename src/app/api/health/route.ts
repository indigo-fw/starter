import { sql } from 'drizzle-orm';

import { getClientIp } from '@/core/lib/api/client-ip';
import { memoryRateLimit } from '@/core/lib/api/edge-rate-limit';
import { createHealthHandler } from '@/core/lib/api/health';
import {
  createProbePool,
  getHealthAction,
  healthAnswer,
  registerHealthAction,
} from '@/core/lib/api/health-actions';
import {
  brevoMailCredits,
  brevoMailReady,
  getTransport,
} from '@/core/lib/email';
import { getBuildInfo } from '@/core/lib/infra/build-info';
import { getMemorySnapshot } from '@/core/lib/infra/memory-stats';
import { BULLMQ_PREFIX } from '@/core/lib/infra/queue';
import { getRequestRedis } from '@/core/lib/infra/redis';
import { db } from '@/server/db';

export const dynamic = 'force-dynamic';

const CHECKS = [
  {
    name: 'database',
    check: async () => {
      await db.execute(sql`SELECT 1`);
    },
  },
  {
    name: 'redis',
    check: async () => {
      // Fail-fast connection: the BullMQ profile buffers commands forever
      // while Redis is down, which would hang the probe instead of failing it.
      const redis = getRequestRedis();
      if (!redis) return; // Not configured — not an error
      await redis.ping();
    },
  },
  // Memory and queue backlog describe load, not liveness: reported as
  // `degraded` only. Gating on them would restart-loop a busy process (heap
  // > 512 MB on a 2 GB container) or flip every replica unhealthy at once
  // when one newsletter is sent (>100 queued emails).
  {
    name: 'memory',
    critical: false,
    check: async () => {
      const heapUsedMB = Math.round(
        process.memoryUsage().heapUsed / 1024 / 1024
      );
      if (heapUsedMB > 512) {
        throw new Error(`High heap usage: ${heapUsedMB}MB`);
      }
    },
  },
  {
    name: 'queue',
    critical: false,
    check: async () => {
      const redis = getRequestRedis();
      if (!redis) return;
      const waiting = await redis
        .llen(`${BULLMQ_PREFIX}:email:wait`)
        .catch(() => 0);
      if (waiting > 100) {
        throw new Error(`Email queue backlog: ${waiting} jobs waiting`);
      }
    },
  },
];

let handler: (() => Promise<Response>) | null = null;

async function getHandler(): Promise<() => Promise<Response>> {
  if (handler) return handler;
  const build = await getBuildInfo();
  handler = createHealthHandler(CHECKS, {
    startedAt: Date.now() - process.uptime() * 1000,
    extra: {
      build,
      // A getter: the response spreads `extra`, which reads it per request —
      // so memory + registered counters are live, not frozen at first call.
      get memory() {
        return getMemorySnapshot();
      },
    },
  });
  return handler;
}

type Probe = { status: 'ok' | 'low' | 'error' };

async function probeSmtp(): Promise<Probe> {
  const transport = getTransport();
  if (!transport) return { status: 'error' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), 5_000);
  });
  try {
    await Promise.race([transport.verify(), late]);
    return { status: 'ok' };
  } catch {
    return { status: 'error' };
  } finally {
    clearTimeout(timer);
  }
}

async function probeBrevo(): Promise<Probe> {
  if (!brevoMailReady()) return { status: 'error' };
  try {
    const credits = await brevoMailCredits();
    const low = Number(process.env.BREVO_LOW_CREDIT_THRESHOLD || 1000);
    // The number of credits is for staff, the monitor needs only the state.
    return { status: credits !== null && credits <= low ? 'low' : 'ok' };
  } catch {
    return { status: 'error' };
  }
}

const shared = createProbePool();
registerHealthAction('smtp', async () =>
  healthAnswer(await shared('smtp', probeSmtp))
);
registerHealthAction('brevo', async () =>
  healthAnswer(await shared('brevo', probeBrevo))
);

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const action = params.get('action');
  if (action === null) return (await getHandler())();
  const run = getHealthAction(action);
  if (!run)
    return healthAnswer({ status: 'error', error: 'Unknown action' }, 400);
  if (!memoryRateLimit(`health:${getClientIp(request.headers)}`, 60_000, 60))
    return healthAnswer({ status: 'error', error: 'Too many requests' }, 429);
  try {
    return await run(params);
  } catch {
    // Connection errors name hosts, so they stay out of a public answer.
    return healthAnswer({ service: action, status: 'error' });
  }
}
