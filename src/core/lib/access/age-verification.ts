import { TRPCError } from '@trpc/server';
import { and, count, desc, eq, gt, gte, inArray, lt, sql } from 'drizzle-orm';
import { z } from 'zod';

import { createLogger } from '@/core/lib/infra/logger';
import { registerMemoryStat } from '@/core/lib/infra/memory-stats';
import { checkRateLimit } from '@/core/lib/infra/rate-limit';
import { getRequestRedis } from '@/core/lib/infra/redis';
import { type DbClient, db } from '@/server/db';
import {
  ageVerificationAttempts,
  userAgeLevels,
} from '@/server/db/schema/age-verification';

const logger = createLogger('age-verification');

/**
 * Identity / age verification extension point.
 *
 * A provider (for example Yoti) creates hosted sessions and reports their
 * result. Core stores attempts, applies a completed result as an upgrade-only
 * verified level per account and guards the unauthenticated callback. The
 * level a provider grants is fixed by the provider registration, never by the
 * callback request. Deployments decide what levels mean through their adult
 * access policy.
 */
export type ProviderResultStatus =
  'pending' | 'in_progress' | 'complete' | 'fail' | 'expired';

export interface AgeVerificationProvider {
  /** Stable id used in the callback URL, e.g. "yoti". */
  id: string;
  /** Verified level a completed session grants. */
  level: number;
  createSession(input: {
    userId: string;
    attemptId: string;
    callbackUrl: string;
  }): Promise<{
    sessionId: string;
    sessionUrl: string;
    expiresAt?: Date | null;
  }>;
  getResult(
    sessionId: string
  ): Promise<{ status: ProviderResultStatus; method?: string | null }>;
  /** URL that resumes an open session without creating a new one. */
  resumeUrl(sessionId: string): string;
  /** Reads the provider's own callback parameters; defaults to `sessionId`. */
  callbackSessionId?(params: URLSearchParams): string | null;
}

const providerSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
  level: z.number().int().min(1).max(100),
});
const resultSchema = z.object({
  status: z.enum(['pending', 'in_progress', 'complete', 'fail', 'expired']),
  method: z.string().max(50).nullish(),
});
const sessionSchema = z.object({
  sessionId: z.string().min(1).max(255),
  sessionUrl: z.string().url().max(2048),
  expiresAt: z.date().nullish(),
});

export interface AgeVerificationConfig {
  /** Failed attempts allowed per account in 24 hours before starts are refused. */
  maxFailuresPerDay: number;
  /** Session lifetime when the provider does not report one. */
  sessionTtlMs: number;
  /** App path the callback redirects to with ?status=. */
  resultPath: string;
}
const DEFAULT_CONFIG: AgeVerificationConfig = {
  maxFailuresPerDay: 3,
  sessionTtlMs: 60 * 60 * 1000,
  resultPath: '/age-verification',
};
const DAY_MS = 24 * 60 * 60 * 1000;
/** A creating attempt older than this lost its process; it no longer blocks a start. */
const CREATING_STALE_MS = 2 * 60 * 1000;
/**
 * Provider polls are budgeted per session and per entry point. The callback
 * keeps its own budget so a status page left open can never throttle the
 * redirect that completes verification. Both fail open without Redis.
 */
const POLL_BUDGETS = {
  /** A real user lands on the callback once or twice; each run polls up to three times. */
  callback: { windowMs: 10 * 60 * 1000, maxRequests: 10 },
  /** Status checks: one page refreshing every 10 seconds stays within it. */
  status: { windowMs: 10 * 60 * 1000, maxRequests: 60 },
} as const;
/** Refresh cadence the status UI should use while a session is open. */
export const AGE_VERIFICATION_STATUS_REFRESH_MS = 10_000;
const MAX_PROVIDERS = 8;

// Process-global: startup and route bundles load separate module instances.
const STATE_KEY = Symbol.for('indigo.ageVerification');
const runtime = globalThis as typeof globalThis & {
  [STATE_KEY]?: {
    providers: Map<string, AgeVerificationProvider>;
    config: AgeVerificationConfig;
  };
};
const state = (runtime[STATE_KEY] ??= {
  providers: new Map(),
  config: { ...DEFAULT_CONFIG },
});
registerMemoryStat('ageVerification.providers', () => state.providers.size);

export function registerAgeVerificationProvider(
  provider: AgeVerificationProvider
): () => void {
  providerSchema.parse(provider);
  if (
    !state.providers.has(provider.id) &&
    state.providers.size >= MAX_PROVIDERS
  )
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Too many age verification providers',
    });
  state.providers.set(provider.id, provider);
  return () => {
    if (state.providers.get(provider.id) === provider)
      state.providers.delete(provider.id);
  };
}

export function configureAgeVerification(
  config: Partial<AgeVerificationConfig>
): void {
  const next = { ...state.config, ...config };
  z.object({
    maxFailuresPerDay: z.number().int().min(1).max(100),
    sessionTtlMs: z
      .number()
      .int()
      .min(60_000)
      .max(24 * 60 * 60 * 1000),
    resultPath: z.string().regex(/^\/[A-Za-z0-9/_-]{0,200}$/),
  }).parse(next);
  state.config = next;
}

export function ageVerificationConfig(): AgeVerificationConfig {
  return state.config;
}

function resolveProvider(id?: string): AgeVerificationProvider {
  const provider = id
    ? state.providers.get(id)
    : state.providers.values().next().value;
  if (!provider)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Age verification is not available',
    });
  return provider;
}

export function getAgeVerificationProvider(
  id: string
): AgeVerificationProvider | undefined {
  return state.providers.get(id);
}

type Client = DbClient;
type Attempt = typeof ageVerificationAttempts.$inferSelect;

export async function getVerifiedAgeLevel(
  userId: string,
  client: Client = db
): Promise<number> {
  const [row] = await client
    .select({ level: userAgeLevels.level })
    .from(userAgeLevels)
    .where(eq(userAgeLevels.userId, z.string().uuid().parse(userId)))
    .limit(1);
  return row?.level ?? 0;
}

/** Upgrade-only: a lower or equal level never replaces a higher one. */
export async function raiseVerifiedAgeLevel(
  client: Client,
  userId: string,
  level: number,
  source: string
): Promise<void> {
  const now = new Date();
  await client
    .insert(userAgeLevels)
    .values({ userId, level, source, verifiedAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: userAgeLevels.userId,
      set: { level, source, verifiedAt: now, updatedAt: now },
      setWhere: sql`${userAgeLevels.level} < ${level}`,
    });
}

/** When staff asked for a new check. Older proof, here or imported, no longer counts. */
export async function ageRecheckRequestedAt(
  client: Client,
  userId: string
): Promise<Date | null> {
  const [row] = await client.execute<{ at: string }>(
    sql`SELECT requested_at::text AS at FROM public.cms_age_rechecks WHERE user_id=${userId} LIMIT 1`
  );
  return row ? new Date(row.at + 'Z') : null;
}

/** The account keeps its history but has to prove its age again. */
export async function requestAgeRecheck(
  tx: Client,
  userId: string
): Promise<void> {
  await tx.execute(
    sql`INSERT INTO public.cms_age_rechecks(user_id) VALUES(${userId})
        ON CONFLICT(user_id) DO UPDATE SET requested_at=clock_timestamp() AT TIME ZONE 'UTC'`
  );
  await tx.delete(userAgeLevels).where(eq(userAgeLevels.userId, userId));
}

async function allowSessionPoll(
  kind: keyof typeof POLL_BUDGETS,
  provider: string,
  sessionId: string
) {
  const result = await checkRateLimit(
    getRequestRedis(),
    `age-verification:${kind}:${provider}:${sessionId}`,
    POLL_BUDGETS[kind]
  );
  return result.allowed;
}

/**
 * Records the provider's answer. A completed attempt is final; the verified
 * level comes from the registered provider. Returns the attempt as stored.
 */
async function applyResult(
  attempt: Attempt,
  provider: AgeVerificationProvider,
  value: unknown
): Promise<Attempt> {
  const result = resultSchema.parse(value);
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(ageVerificationAttempts)
      .where(eq(ageVerificationAttempts.id, attempt.id))
      .limit(1)
      .for('update');
    if (!current) return attempt;
    if (current.status === 'complete') {
      // A repeated callback must not bring back proof that staff rejected.
      const recheck = await ageRecheckRequestedAt(tx, current.userId);
      if (
        current.level &&
        (!recheck || (current.verifiedAt && current.verifiedAt > recheck))
      )
        await raiseVerifiedAgeLevel(
          tx,
          current.userId,
          current.level,
          current.provider
        );
      return current;
    }
    const now = new Date();
    const complete = result.status === 'complete';
    const [stored] = await tx
      .update(ageVerificationAttempts)
      .set({
        status: result.status,
        method: result.method ?? current.method,
        level: complete ? provider.level : current.level,
        verifiedAt: complete ? now : current.verifiedAt,
        updatedAt: now,
      })
      .where(eq(ageVerificationAttempts.id, current.id))
      .returning();
    if (complete)
      await raiseVerifiedAgeLevel(
        tx,
        current.userId,
        provider.level,
        provider.id
      );
    return stored ?? current;
  });
}

async function expireStale(userId: string) {
  const now = new Date();
  await db
    .update(ageVerificationAttempts)
    .set({ status: 'expired', updatedAt: now })
    .where(
      and(
        eq(ageVerificationAttempts.userId, userId),
        inArray(ageVerificationAttempts.status, ['pending', 'in_progress']),
        lt(ageVerificationAttempts.expiresAt, now)
      )
    );
  await db
    .update(ageVerificationAttempts)
    .set({ status: 'error', updatedAt: now })
    .where(
      and(
        eq(ageVerificationAttempts.userId, userId),
        eq(ageVerificationAttempts.status, 'creating'),
        lt(
          ageVerificationAttempts.createdAt,
          new Date(now.getTime() - CREATING_STALE_MS)
        )
      )
    );
}

async function recentFailures(client: Client, userId: string) {
  const since = new Date(Date.now() - DAY_MS);
  const [row] = await client
    .select({
      n: count(),
      oldest: sql<Date | null>`min(${ageVerificationAttempts.createdAt})`,
    })
    .from(ageVerificationAttempts)
    .where(
      and(
        eq(ageVerificationAttempts.userId, userId),
        eq(ageVerificationAttempts.status, 'fail'),
        gte(ageVerificationAttempts.createdAt, since)
      )
    );
  return {
    count: row?.n ?? 0,
    oldest: row?.oldest ? new Date(row.oldest) : null,
  };
}

/** Starts or resumes a hosted verification session for the account. */
export async function startAgeVerification(input: {
  userId: string;
  providerId?: string;
  callbackBaseUrl: string;
}): Promise<{ url: string; resumed: boolean }> {
  const userId = z.string().uuid().parse(input.userId);
  const provider = resolveProvider(input.providerId);
  if ((await getVerifiedAgeLevel(userId)) >= provider.level)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Age verification is already complete',
    });
  await expireStale(userId);
  // The reservation commits before the provider call so a double click cannot
  // open two paid provider sessions, and no lock is held across the network.
  type Reservation =
    { kind: 'resume'; sessionId: string } | { kind: 'new'; attempt: Attempt };
  const reserved = await db.transaction(async (tx): Promise<Reservation> => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('age-verification'), hashtext(${userId}))`
    );
    const [open] = await tx
      .select()
      .from(ageVerificationAttempts)
      .where(
        and(
          eq(ageVerificationAttempts.userId, userId),
          eq(ageVerificationAttempts.provider, provider.id),
          inArray(ageVerificationAttempts.status, [
            'creating',
            'pending',
            'in_progress',
          ])
        )
      )
      .orderBy(desc(ageVerificationAttempts.createdAt))
      .limit(1);
    if (open?.status === 'creating')
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Age verification is already starting',
      });
    if (open?.sessionId) return { kind: 'resume', sessionId: open.sessionId };
    const failures = await recentFailures(tx, userId);
    if (failures.count >= state.config.maxFailuresPerDay)
      throw new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message:
          'Maximum verification attempts reached. Try again in 24 hours.',
      });
    const [attempt] = await tx
      .insert(ageVerificationAttempts)
      .values({ userId, provider: provider.id, status: 'creating' })
      .returning();
    if (!attempt)
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Unable to start age verification',
      });
    return { kind: 'new', attempt };
  });
  if (reserved.kind === 'resume')
    return { url: provider.resumeUrl(reserved.sessionId), resumed: true };
  const attempt = reserved.attempt;
  let session: z.infer<typeof sessionSchema>;
  try {
    session = sessionSchema.parse(
      await provider.createSession({
        userId,
        attemptId: attempt.id,
        callbackUrl: `${input.callbackBaseUrl.replace(/\/$/, '')}/api/age-verification/${provider.id}/callback`,
      })
    );
  } catch (error) {
    logger.warn('Age verification session could not be created', {
      provider: provider.id,
      error: error instanceof Error ? error.message : String(error),
    });
    await db
      .update(ageVerificationAttempts)
      .set({ status: 'error', updatedAt: new Date() })
      .where(eq(ageVerificationAttempts.id, attempt.id));
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: 'Age verification is temporarily unavailable',
    });
  }
  await db
    .update(ageVerificationAttempts)
    .set({
      sessionId: session.sessionId,
      status: 'pending',
      expiresAt:
        session.expiresAt ?? new Date(Date.now() + state.config.sessionTtlMs),
      updatedAt: new Date(),
    })
    .where(eq(ageVerificationAttempts.id, attempt.id));
  return { url: session.sessionUrl, resumed: false };
}

export interface AgeVerificationStatus {
  level: number;
  providers: { id: string; level: number }[];
  open: { provider: string; status: string } | null;
  canRetry: boolean;
  retryAvailableAt: Date | null;
}

/**
 * Status for the account. Polls an open session once, and re-polls the newest
 * failed session that is still alive (providers allow in-portal retries)
 * within the shared per-session budget.
 */
export async function refreshAgeVerification(
  value: string
): Promise<AgeVerificationStatus> {
  const userId = z.string().uuid().parse(value);
  await expireStale(userId);
  const [open] = await db
    .select()
    .from(ageVerificationAttempts)
    .where(
      and(
        eq(ageVerificationAttempts.userId, userId),
        inArray(ageVerificationAttempts.status, ['pending', 'in_progress'])
      )
    )
    .orderBy(desc(ageVerificationAttempts.createdAt))
    .limit(1);
  let candidate = open;
  if (!candidate) {
    const [failed] = await db
      .select()
      .from(ageVerificationAttempts)
      .where(
        and(
          eq(ageVerificationAttempts.userId, userId),
          eq(ageVerificationAttempts.status, 'fail'),
          gt(ageVerificationAttempts.expiresAt, new Date())
        )
      )
      .orderBy(desc(ageVerificationAttempts.createdAt))
      .limit(1);
    candidate = failed;
  }
  let current: Attempt | undefined = candidate;
  const provider = candidate
    ? state.providers.get(candidate.provider)
    : undefined;
  if (
    candidate?.sessionId &&
    provider &&
    (await allowSessionPoll('status', provider.id, candidate.sessionId))
  ) {
    try {
      current = await applyResult(
        candidate,
        provider,
        await provider.getResult(candidate.sessionId)
      );
    } catch (error) {
      // An open session the provider cannot answer for blocks every resume;
      // retire it so the customer can start again.
      if (candidate.status !== 'fail') {
        await db
          .update(ageVerificationAttempts)
          .set({ status: 'expired', updatedAt: new Date() })
          .where(eq(ageVerificationAttempts.id, candidate.id));
        current = undefined;
      }
      logger.info('Age verification poll failed', {
        provider: candidate.provider,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const failures = await recentFailures(db, userId);
  const canRetry = failures.count < state.config.maxFailuresPerDay;
  return {
    level: await getVerifiedAgeLevel(userId),
    providers: [...state.providers.values()].map((p) => ({
      id: p.id,
      level: p.level,
    })),
    open:
      current && ['pending', 'in_progress'].includes(current.status)
        ? { provider: current.provider, status: current.status }
        : null,
    canRetry,
    retryAvailableAt:
      !canRetry && failures.oldest
        ? new Date(failures.oldest.getTime() + DAY_MS)
        : null,
  };
}

export type CallbackOutcome =
  'success' | 'processing' | 'failed' | 'throttled' | 'error';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The provider's callback is an unsigned browser redirect. Its only trust is
 * re-reading the result from the provider: nothing in the request grants a
 * level, and a completed attempt answers from its stored level.
 */
export async function handleAgeVerificationCallback(
  providerId: string,
  params: URLSearchParams,
  options: { retryDelayMs?: number } = {}
): Promise<CallbackOutcome> {
  const provider = state.providers.get(providerId);
  if (!provider) return 'error';
  const sessionId = (
    provider.callbackSessionId?.(params) ?? params.get('sessionId')
  )?.trim();
  if (!sessionId || sessionId.length > 255) return 'error';
  const [attempt] = await db
    .select()
    .from(ageVerificationAttempts)
    .where(
      and(
        eq(ageVerificationAttempts.provider, provider.id),
        eq(ageVerificationAttempts.sessionId, sessionId)
      )
    )
    .limit(1);
  if (!attempt) {
    logger.warn('Age verification callback for an unknown session', {
      provider: provider.id,
    });
    return 'error';
  }
  if (attempt.status === 'complete' && attempt.level) {
    // Heals a crash between the attempt and level writes; never asks again.
    await raiseVerifiedAgeLevel(
      db,
      attempt.userId,
      attempt.level,
      attempt.provider
    );
    return 'success';
  }
  if (!(await allowSessionPoll('callback', provider.id, sessionId)))
    return 'throttled';
  try {
    let result = resultSchema.parse(await provider.getResult(sessionId));
    for (
      let i = 1;
      i < 3 && !['complete', 'fail', 'expired'].includes(result.status);
      i++
    ) {
      await sleep(options.retryDelayMs ?? 1000);
      result = resultSchema.parse(await provider.getResult(sessionId));
    }
    const stored = await applyResult(attempt, provider, result);
    if (stored.status === 'complete') return 'success';
    if (stored.status === 'pending' || stored.status === 'in_progress')
      return 'processing';
    return 'failed';
  } catch (error) {
    logger.error('Age verification callback failed', {
      provider: provider.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'error';
  }
}

/** Account erasure removes verification evidence with the account. */
export async function eraseAgeVerification(
  client: Client,
  userId: string
): Promise<void> {
  await client
    .delete(ageVerificationAttempts)
    .where(eq(ageVerificationAttempts.userId, userId));
  await client.delete(userAgeLevels).where(eq(userAgeLevels.userId, userId));
  await client.execute(
    sql`DELETE FROM public.cms_age_rechecks WHERE user_id=${userId}`
  );
}

/** Portable account data: levels and attempt history, never provider session ids. */
export async function exportAgeVerification(client: Client, userId: string) {
  const [level] = await client
    .select({
      level: userAgeLevels.level,
      source: userAgeLevels.source,
      verifiedAt: userAgeLevels.verifiedAt,
    })
    .from(userAgeLevels)
    .where(eq(userAgeLevels.userId, userId))
    .limit(1);
  const attempts = await client
    .select({
      provider: ageVerificationAttempts.provider,
      status: ageVerificationAttempts.status,
      method: ageVerificationAttempts.method,
      level: ageVerificationAttempts.level,
      createdAt: ageVerificationAttempts.createdAt,
      verifiedAt: ageVerificationAttempts.verifiedAt,
    })
    .from(ageVerificationAttempts)
    .where(eq(ageVerificationAttempts.userId, userId))
    .orderBy(desc(ageVerificationAttempts.createdAt))
    .limit(1000);
  return {
    level: level ?? null,
    recheckRequestedAt: await ageRecheckRequestedAt(client, userId),
    attempts,
  };
}
