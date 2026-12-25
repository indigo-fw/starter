import {
  type AgeVerificationProvider,
  type ProviderResultStatus,
  configureAgeVerification,
  eraseAgeVerification,
  exportAgeVerification,
  getVerifiedAgeLevel,
  handleAgeVerificationCallback,
  raiseVerifiedAgeLevel,
  refreshAgeVerification,
  registerAgeVerificationProvider,
  startAgeVerification,
} from '../access/age-verification';
import { blockUserWrites } from '../analytics/user-write-fence';
import { eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';

import type { DrizzleDB } from '@/server/db';
import * as schema from '@/server/db/schema';
import {
  ageVerificationAttempts,
  userAgeLevels,
} from '@/server/db/schema/age-verification';
import { user } from '@/server/db/schema/auth';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const runtime = vi.hoisted(() => ({
  db: undefined as DrizzleDB | undefined,
  allowPoll: true,
  counts: new Map<string, number>(),
}));
vi.mock('@/server/db', () => ({
  get db() {
    if (!runtime.db) throw new Error('Missing synthetic DB');
    return runtime.db;
  },
}));
// A counting limiter per key, so budgets behave as they would with Redis.
vi.mock('@/core/lib/infra/rate-limit', () => ({
  checkRateLimit: (
    _redis: unknown,
    key: string,
    config: { maxRequests: number }
  ) => {
    const used = (runtime.counts.get(key) ?? 0) + 1;
    runtime.counts.set(key, used);
    return Promise.resolve({
      allowed: runtime.allowPoll && used <= config.maxRequests,
      remaining: Math.max(0, config.maxRequests - used),
      retryAfterMs: 0,
    });
  },
}));
vi.mock('@/core/lib/infra/redis', () => ({ getRequestRedis: () => null }));

let client: ReturnType<typeof postgres>;
const users: string[] = [];
let release: (() => void) | undefined;
function db() {
  if (!runtime.db) throw new Error('Missing synthetic DB');
  return runtime.db;
}
function provider(level = 4) {
  const value = {
    id: 'synthetic-id',
    level,
    createSession: vi.fn(async ({ attemptId }: { attemptId: string }) => ({
      sessionId: 'session-' + attemptId,
      sessionUrl: 'https://verify.example.test/s/' + attemptId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    })),
    getResult: vi.fn(
      async (): Promise<{
        status: ProviderResultStatus;
        method?: string | null;
      }> => ({ status: 'complete', method: 'AGE_ESTIMATION' })
    ),
    resumeUrl: (sessionId: string) =>
      'https://verify.example.test/resume/' + sessionId,
  } satisfies AgeVerificationProvider;
  release?.();
  release = registerAgeVerificationProvider(value);
  return value;
}
beforeAll(() => {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('Test DB required');
  const url = new URL(raw);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local DB required');
  client = postgres(raw, { max: 4 });
  runtime.db = drizzle(client, { schema }) as unknown as DrizzleDB;
});
beforeEach(() => {
  runtime.allowPoll = true;
  runtime.counts.clear();
  configureAgeVerification({ maxFailuresPerDay: 3 });
});
afterEach(() => {
  release?.();
  release = undefined;
});
afterAll(async () => {
  await db().delete(user).where(inArray(user.id, users));
  await db()
    .delete(userWriteFences)
    .where(inArray(userWriteFences.userId, users));
  await client.end();
});
async function customer() {
  const id = crypto.randomUUID();
  users.push(id);
  await db()
    .insert(user)
    .values({ id, name: 'Synthetic', email: id + '@example.test' });
  return id;
}
async function attempts(userId: string) {
  return db()
    .select()
    .from(ageVerificationAttempts)
    .where(eq(ageVerificationAttempts.userId, userId))
    .limit(50);
}
const base = 'https://app.example.test';

it('starts one provider session per double click and resumes it instead of opening another', async () => {
  const p = provider();
  const userId = await customer();
  const results = await Promise.allSettled([
    startAgeVerification({ userId, callbackBaseUrl: base }),
    startAgeVerification({ userId, callbackBaseUrl: base }),
  ]);
  expect(p.createSession).toHaveBeenCalledTimes(1);
  expect(p.createSession.mock.calls[0]?.[0]).toMatchObject({
    userId,
    callbackUrl: base + '/api/age-verification/synthetic-id/callback',
  });
  const rejected = results.filter((r) => r.status === 'rejected');
  for (const r of rejected)
    expect((r as PromiseRejectedResult).reason).toMatchObject({
      code: 'CONFLICT',
    });
  const [row] = await attempts(userId);
  expect(row).toMatchObject({ status: 'pending', level: null });
  const resumed = await startAgeVerification({ userId, callbackBaseUrl: base });
  expect(resumed).toEqual({
    url: 'https://verify.example.test/resume/' + row!.sessionId,
    resumed: true,
  });
  expect(p.createSession).toHaveBeenCalledTimes(1);
});

it('grants only the provider level from its own result, idempotently, through the callback', async () => {
  const p = provider(4);
  const userId = await customer();
  await startAgeVerification({ userId, callbackBaseUrl: base });
  const [row] = await attempts(userId);
  // Caller-supplied values never matter: only the session id is read.
  const params = new URLSearchParams({
    sessionId: row!.sessionId!,
    level: '99',
    status: 'complete',
  });
  expect(
    await handleAgeVerificationCallback('synthetic-id', params, {
      retryDelayMs: 0,
    })
  ).toBe('success');
  expect(await getVerifiedAgeLevel(userId)).toBe(4);
  expect((await attempts(userId))[0]).toMatchObject({
    status: 'complete',
    level: 4,
    method: 'AGE_ESTIMATION',
  });
  p.getResult.mockClear();
  runtime.allowPoll = false;
  expect(
    await handleAgeVerificationCallback('synthetic-id', params, {
      retryDelayMs: 0,
    })
  ).toBe('success');
  expect(p.getResult).not.toHaveBeenCalled();
});

it('rejects unknown sessions and providers and throttles repeated provider polls', async () => {
  const p = provider();
  const userId = await customer();
  await startAgeVerification({ userId, callbackBaseUrl: base });
  const [row] = await attempts(userId);
  expect(
    await handleAgeVerificationCallback(
      'synthetic-id',
      new URLSearchParams({ sessionId: 'unknown' })
    )
  ).toBe('error');
  expect(
    await handleAgeVerificationCallback(
      'missing',
      new URLSearchParams({ sessionId: row!.sessionId! })
    )
  ).toBe('error');
  expect(
    await handleAgeVerificationCallback('synthetic-id', new URLSearchParams())
  ).toBe('error');
  runtime.allowPoll = false;
  expect(
    await handleAgeVerificationCallback(
      'synthetic-id',
      new URLSearchParams({ sessionId: row!.sessionId! })
    )
  ).toBe('throttled');
  expect(p.getResult).not.toHaveBeenCalled();
  expect(await getVerifiedAgeLevel(userId)).toBe(0);
});

it('reports a still-running session as processing and a failed one as failed without granting', async () => {
  const p = provider();
  const userId = await customer();
  await startAgeVerification({ userId, callbackBaseUrl: base });
  const [row] = await attempts(userId);
  const params = new URLSearchParams({ sessionId: row!.sessionId! });
  p.getResult.mockResolvedValue({ status: 'in_progress', method: null });
  expect(
    await handleAgeVerificationCallback('synthetic-id', params, {
      retryDelayMs: 0,
    })
  ).toBe('processing');
  expect(p.getResult).toHaveBeenCalledTimes(3);
  p.getResult.mockResolvedValue({ status: 'fail', method: null });
  expect(
    await handleAgeVerificationCallback('synthetic-id', params, {
      retryDelayMs: 0,
    })
  ).toBe('failed');
  expect(await getVerifiedAgeLevel(userId)).toBe(0);
  p.getResult.mockRejectedValue(new Error('provider down'));
  expect(
    await handleAgeVerificationCallback('synthetic-id', params, {
      retryDelayMs: 0,
    })
  ).toBe('error');
});

it('never lowers a higher verified level, in code or directly in the database', async () => {
  provider(3);
  const userId = await customer();
  await raiseVerifiedAgeLevel(db(), userId, 4, 'synthetic-other');
  await expect(
    startAgeVerification({ userId, callbackBaseUrl: base })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await raiseVerifiedAgeLevel(db(), userId, 2, 'synthetic-lower');
  expect(await getVerifiedAgeLevel(userId)).toBe(4);
  await expect(
    db()
      .update(userAgeLevels)
      .set({ level: 1 })
      .where(eq(userAgeLevels.userId, userId))
  ).rejects.toThrow();
  expect(await getVerifiedAgeLevel(userId)).toBe(4);
});

it('caps failures per day and re-polls a failed but still open session once', async () => {
  const p = provider();
  const userId = await customer();
  for (let i = 0; i < 3; i++) {
    await db()
      .insert(ageVerificationAttempts)
      .values({
        userId,
        provider: 'synthetic-id',
        sessionId: 'failed-' + i + '-' + userId,
        status: 'fail',
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      });
  }
  await expect(
    startAgeVerification({ userId, callbackBaseUrl: base })
  ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  p.getResult.mockResolvedValue({ status: 'fail', method: null });
  const blocked = await refreshAgeVerification(userId);
  expect(blocked).toMatchObject({ canRetry: false, level: 0 });
  expect(blocked.retryAvailableAt).toBeInstanceOf(Date);
  p.getResult.mockResolvedValue({ status: 'complete', method: 'DOC_SCAN' });
  expect(await refreshAgeVerification(userId)).toMatchObject({ level: 4 });
});

it('polls an open session on status, and retires one the provider cannot answer for', async () => {
  const p = provider();
  const userId = await customer();
  await startAgeVerification({ userId, callbackBaseUrl: base });
  p.getResult.mockResolvedValue({ status: 'in_progress', method: null });
  expect((await refreshAgeVerification(userId)).open).toEqual({
    provider: 'synthetic-id',
    status: 'in_progress',
  });
  p.getResult.mockRejectedValue(new Error('session gone'));
  expect((await refreshAgeVerification(userId)).open).toBeNull();
  expect((await attempts(userId))[0]?.status).toBe('expired');
  const restarted = await startAgeVerification({
    userId,
    callbackBaseUrl: base,
  });
  expect(restarted.resumed).toBe(false);
});

it('marks the attempt failed and allows a retry when the provider cannot create a session', async () => {
  const p = provider();
  const userId = await customer();
  p.createSession.mockRejectedValueOnce(new Error('unconfigured'));
  await expect(
    startAgeVerification({ userId, callbackBaseUrl: base })
  ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
  expect((await attempts(userId))[0]?.status).toBe('error');
  await expect(
    startAgeVerification({ userId, callbackBaseUrl: base })
  ).resolves.toMatchObject({ resumed: false });
});

it('exports levels without provider session ids and erases everything under the account fence', async () => {
  provider();
  const userId = await customer();
  await startAgeVerification({ userId, callbackBaseUrl: base });
  const [row] = await attempts(userId);
  await handleAgeVerificationCallback(
    'synthetic-id',
    new URLSearchParams({ sessionId: row!.sessionId! }),
    { retryDelayMs: 0 }
  );
  const exported = await exportAgeVerification(db(), userId);
  expect(exported.level).toMatchObject({ level: 4, source: 'synthetic-id' });
  expect(JSON.stringify(exported)).not.toContain(row!.sessionId!);
  await blockUserWrites(db(), userId);
  await expect(
    raiseVerifiedAgeLevel(db(), userId, 9, 'late-writer')
  ).rejects.toThrow();
  const { withUserErasureWrite } =
    await import('../analytics/user-write-fence');
  await withUserErasureWrite(db(), userId, (tx) =>
    eraseAgeVerification(tx, userId)
  );
  expect(await attempts(userId)).toHaveLength(0);
  expect(await getVerifiedAgeLevel(userId)).toBe(0);
});

it('keeps the callback budget intact however long a status page polls', async () => {
  const p = provider(4);
  const userId = await customer();
  await startAgeVerification({ userId, callbackBaseUrl: base });
  const [row] = await attempts(userId);
  p.getResult.mockResolvedValue({ status: 'in_progress', method: null });
  // Twenty minutes of a page refreshing every 10 seconds in one window.
  for (let i = 0; i < 120; i++) await refreshAgeVerification(userId);
  expect(p.getResult).toHaveBeenCalledTimes(60);
  expect((await refreshAgeVerification(userId)).open).toEqual({
    provider: 'synthetic-id',
    status: 'in_progress',
  });
  p.getResult.mockResolvedValue({
    status: 'complete',
    method: 'AGE_ESTIMATION',
  });
  expect(
    await handleAgeVerificationCallback(
      'synthetic-id',
      new URLSearchParams({ sessionId: row!.sessionId! }),
      { retryDelayMs: 0 }
    )
  ).toBe('success');
  expect(await getVerifiedAgeLevel(userId)).toBe(4);
  const keys = [...runtime.counts.keys()];
  expect(keys.some((k) => k.startsWith('age-verification:status:'))).toBe(true);
  expect(keys.some((k) => k.startsWith('age-verification:callback:'))).toBe(
    true
  );
});

it('throttles only the callback once its own budget is used, leaving status polls working', async () => {
  const p = provider(4);
  const userId = await customer();
  await startAgeVerification({ userId, callbackBaseUrl: base });
  const [row] = await attempts(userId);
  const params = new URLSearchParams({ sessionId: row!.sessionId! });
  p.getResult.mockResolvedValue({ status: 'in_progress', method: null });
  for (let i = 0; i < 10; i++)
    expect(
      await handleAgeVerificationCallback('synthetic-id', params, {
        retryDelayMs: 0,
      })
    ).toBe('processing');
  expect(
    await handleAgeVerificationCallback('synthetic-id', params, {
      retryDelayMs: 0,
    })
  ).toBe('throttled');
  p.getResult.mockResolvedValue({
    status: 'complete',
    method: 'AGE_ESTIMATION',
  });
  expect(await refreshAgeVerification(userId)).toMatchObject({
    level: 4,
    open: null,
  });
});
