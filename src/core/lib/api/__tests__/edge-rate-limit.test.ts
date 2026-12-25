import {
  edgeRateLimit,
  memoryRateLimit,
  memoryRateLimitSize,
  resetMemoryRateLimit,
  resetRedisAvailability,
} from '../edge-rate-limit';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Mocks ─────────────────────────────────────────────────────────────────────

const mockGetRedis = vi.fn();
const mockCheckRateLimit = vi.fn();

vi.mock('@/core/lib/infra/memory-stats', () => ({
  registerMemoryStat: vi.fn(),
}));

vi.mock('@/core/lib/infra/redis', () => ({
  getRedis: (...args: unknown[]) => mockGetRedis(...args),
  getRequestRedis: (...args: unknown[]) => mockGetRedis(...args),
}));

vi.mock('@/core/lib/infra/rate-limit', () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}));

// ─── Helpers ───────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.restoreAllMocks();
  resetMemoryRateLimit();
  resetRedisAvailability();
  mockGetRedis.mockReset();
  mockCheckRateLimit.mockReset();
});

// ─── memoryRateLimit ───────────────────────────────────────────────────────────

describe('memoryRateLimit', () => {
  it('allows requests under the limit', () => {
    const now = 1_000_000;
    expect(memoryRateLimit('1.2.3.4', 60_000, 3, now)).toBe(true);
    expect(memoryRateLimit('1.2.3.4', 60_000, 3, now + 100)).toBe(true);
    expect(memoryRateLimit('1.2.3.4', 60_000, 3, now + 200)).toBe(true);
  });

  it('blocks when limit is exceeded', () => {
    const now = 1_000_000;
    // First 3 requests allowed (maxRequests = 3)
    expect(memoryRateLimit('1.2.3.4', 60_000, 3, now)).toBe(true);
    expect(memoryRateLimit('1.2.3.4', 60_000, 3, now + 100)).toBe(true);
    expect(memoryRateLimit('1.2.3.4', 60_000, 3, now + 200)).toBe(true);
    // 4th request blocked
    expect(memoryRateLimit('1.2.3.4', 60_000, 3, now + 300)).toBe(false);
  });

  it('resets after window expires', () => {
    const now = 1_000_000;
    const windowMs = 10_000;

    // Exhaust the limit
    expect(memoryRateLimit('1.2.3.4', windowMs, 2, now)).toBe(true);
    expect(memoryRateLimit('1.2.3.4', windowMs, 2, now + 100)).toBe(true);
    expect(memoryRateLimit('1.2.3.4', windowMs, 2, now + 200)).toBe(false);

    // After the window expires, requests are allowed again
    const afterWindow = now + windowMs + 1;
    expect(memoryRateLimit('1.2.3.4', windowMs, 2, afterWindow)).toBe(true);
  });

  it('tracks different IPs independently', () => {
    const now = 1_000_000;

    // Exhaust limit for IP A
    expect(memoryRateLimit('10.0.0.1', 60_000, 1, now)).toBe(true);
    expect(memoryRateLimit('10.0.0.1', 60_000, 1, now + 100)).toBe(false);

    // IP B should still be allowed
    expect(memoryRateLimit('10.0.0.2', 60_000, 1, now + 200)).toBe(true);
  });

  it('cleans up stale entries after 5 minutes', () => {
    const now = 1_000_000;
    const windowMs = 1_000;

    // Create an entry that will expire
    memoryRateLimit('stale-ip', windowMs, 5, now);

    // Advance past the window so the entry is stale, and past 5 minutes to trigger cleanup
    const afterCleanup = now + 300_001;
    // This call triggers cleanup internally
    memoryRateLimit('fresh-ip', windowMs, 5, afterCleanup);

    // The stale entry should have been cleaned up.
    // Verify by making a new request from the stale IP — it should start fresh (count = 1, allowed)
    expect(memoryRateLimit('stale-ip', windowMs, 1, afterCleanup + 100)).toBe(
      true
    );
  });

  // The cap is what keeps a spoofed-IP flood from growing the map without
  // bound between 5-minute sweeps.
  const CAP = 10_000;

  it('never tracks more than the cap, evicting the oldest entry first', () => {
    const now = 1_000_000;
    for (let i = 0; i < CAP; i++) memoryRateLimit(`ip-${i}`, 60_000, 1, now);
    expect(memoryRateLimitSize()).toBe(CAP);

    // All entries still live → the oldest one (ip-0) makes room.
    memoryRateLimit('ip-new', 60_000, 1, now + 1);
    expect(memoryRateLimitSize()).toBe(CAP);

    // ip-0 was forgotten: it starts fresh (allowed with limit 1)...
    expect(memoryRateLimit('ip-0', 60_000, 1, now + 2)).toBe(true);
    // ...while a surviving entry kept its count.
    expect(memoryRateLimit('ip-new', 60_000, 1, now + 3)).toBe(false);
  });

  it('prefers dropping expired entries over live ones when full', () => {
    const now = 1_000_000;
    const windowMs = 1_000;
    for (let i = 0; i < CAP - 1; i++)
      memoryRateLimit(`old-${i}`, windowMs, 5, now);
    // One live entry inserted last, so plain oldest-first eviction would keep it anyway;
    // the point is that the expired bulk goes, not just a single oldest key.
    memoryRateLimit('live', 60_000, 2, now + 500);
    expect(memoryRateLimitSize()).toBe(CAP);

    memoryRateLimit('newcomer', 60_000, 5, now + windowMs + 1);
    expect(memoryRateLimitSize()).toBe(2);
    expect(memoryRateLimit('live', 60_000, 2, now + windowMs + 2)).toBe(true);
    expect(memoryRateLimit('live', 60_000, 2, now + windowMs + 3)).toBe(false);
  });
});

// ─── edgeRateLimit ─────────────────────────────────────────────────────────────

describe('edgeRateLimit', () => {
  it('uses Redis when available', async () => {
    const fakeRedis = {};
    mockGetRedis.mockReturnValue(fakeRedis);
    mockCheckRateLimit.mockResolvedValue({
      allowed: true,
      remaining: 4,
      retryAfterMs: 0,
    });

    const result = await edgeRateLimit('1.2.3.4', 60_000, 5);

    expect(result).toBe(true);
    expect(mockGetRedis).toHaveBeenCalled();
    expect(mockCheckRateLimit).toHaveBeenCalledWith(
      fakeRedis,
      'rl:proxy:60000:5:1.2.3.4',
      { windowMs: 60_000, maxRequests: 5 }
    );
  });

  it('falls back to memory when Redis returns null', async () => {
    mockGetRedis.mockReturnValue(null);

    // First request allowed (memory fallback)
    const result = await edgeRateLimit('1.2.3.4', 60_000, 5);

    expect(result).toBe(true);
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  it('falls back to memory when Redis throws', async () => {
    mockGetRedis.mockImplementation(() => {
      throw new Error('Connection refused');
    });

    const result = await edgeRateLimit('1.2.3.4', 60_000, 5);

    expect(result).toBe(true);
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  it('caches Redis unavailability during backoff', async () => {
    // First call: Redis throws
    mockGetRedis.mockImplementation(() => {
      throw new Error('Connection refused');
    });
    await edgeRateLimit('1.2.3.4', 60_000, 5);

    // Reset mocks to verify they are NOT called on subsequent requests
    mockGetRedis.mockClear();
    mockCheckRateLimit.mockClear();

    // Second call: should skip Redis entirely (cached unavailability)
    const result = await edgeRateLimit('1.2.3.4', 60_000, 5);

    expect(result).toBe(true);
    expect(mockGetRedis).not.toHaveBeenCalled();
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });
});

describe('independent configured policies', () => {
  it('does not spend the auth allowance through general API browsing', () => {
    const ip = '127.0.0.77',
      now = 1_000_000;
    for (let index = 0; index < 30; index++)
      expect(memoryRateLimit(ip, 60_000, 60, now)).toBe(true);
    for (let index = 0; index < 5; index++)
      expect(memoryRateLimit(ip, 60_000, 5, now)).toBe(true);
    expect(memoryRateLimit(ip, 60_000, 5, now)).toBe(false);
    for (let index = 0; index < 30; index++)
      expect(memoryRateLimit(ip, 60_000, 60, now)).toBe(true);
    expect(memoryRateLimit(ip, 60_000, 60, now)).toBe(false);
  });
  it('keeps different window lengths separate while enforcing both caps', () => {
    const ip = '127.0.0.78',
      now = 1_000_000;
    for (const window of [10_000, 1000]) {
      expect(memoryRateLimit(ip, window, 2, now)).toBe(true);
      expect(memoryRateLimit(ip, window, 2, now)).toBe(true);
      expect(memoryRateLimit(ip, window, 2, now)).toBe(false);
    }
    expect(memoryRateLimit(ip, 1000, 2, now + 1001)).toBe(true);
    expect(memoryRateLimit(ip, 10_000, 2, now + 1001)).toBe(false);
  });
  it('uses stable separate Redis buckets for each policy on the same trusted IP', async () => {
    const fakeRedis = {};
    mockGetRedis.mockReturnValue(fakeRedis);
    mockCheckRateLimit.mockResolvedValue({
      allowed: true,
      remaining: 1,
      retryAfterMs: 0,
    });
    await edgeRateLimit('127.0.0.79', 60_000, 60);
    await edgeRateLimit('127.0.0.79', 60_000, 10);
    await edgeRateLimit('127.0.0.79', 60_000, 60);
    const keys = mockCheckRateLimit.mock.calls.map((call) => call[1]);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[0]).toBe(keys[2]);
  });
});

describe('proxy protection during Redis faults', () => {
  it('counts failures and previous requests in one bounded local allowance even across reconnect', async () => {
    mockGetRedis.mockReturnValue({});
    mockCheckRateLimit.mockResolvedValue({
      allowed: true,
      remaining: 10,
      retryAfterMs: 0,
    });
    for (let i = 0; i < 9; i++)
      expect(await edgeRateLimit('mfa:192.0.2.1', 60000, 10)).toBe(true);
    mockCheckRateLimit.mockRejectedValueOnce(new Error('offline'));
    expect(await edgeRateLimit('mfa:192.0.2.1', 60000, 10)).toBe(true);
    resetRedisAvailability();
    expect(await edgeRateLimit('mfa:192.0.2.1', 60000, 10)).toBe(false);
    expect(await edgeRateLimit('session-read:192.0.2.1', 60000, 10)).toBe(true);
    expect(await edgeRateLimit('192.0.2.1', 60000, 10)).toBe(true);
  });
  it('remembers a remote denial and releases it after the window', async () => {
    let now = 100000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    mockGetRedis.mockReturnValue({});
    mockCheckRateLimit
      .mockResolvedValueOnce({
        allowed: false,
        remaining: 0,
        retryAfterMs: 60000,
      })
      .mockResolvedValue({ allowed: true, remaining: 10, retryAfterMs: 0 });
    expect(await edgeRateLimit('192.0.2.3', 60000, 10)).toBe(false);
    now += 59999;
    expect(await edgeRateLimit('192.0.2.3', 60000, 10)).toBe(false);
    now += 2;
    expect(await edgeRateLimit('192.0.2.3', 60000, 10)).toBe(true);
  });
});

it.each(['missing', 'throws'])(
  'rejoins shared limits automatically after a %s client while retaining the local budget',
  async (mode) => {
    let now = 100000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const key = 'session-read:192.0.2.77';
    mockGetRedis
      .mockImplementationOnce(() => {
        if (mode === 'throws') throw new Error('unavailable');
        return null;
      })
      .mockReturnValue({});
    mockCheckRateLimit.mockResolvedValue({
      allowed: true,
      remaining: 9,
      retryAfterMs: 0,
    });
    expect(await edgeRateLimit(key, 60000, 3)).toBe(true);
    now += 4999;
    expect(await edgeRateLimit(key, 60000, 3)).toBe(true);
    expect(mockGetRedis).toHaveBeenCalledOnce();
    now += 1;
    expect(await edgeRateLimit(key, 60000, 3)).toBe(true);
    expect(mockCheckRateLimit).toHaveBeenCalledOnce();
    expect(await edgeRateLimit(key, 60000, 3)).toBe(false);
    expect(mockCheckRateLimit).toHaveBeenCalledOnce();
    mockCheckRateLimit.mockResolvedValueOnce({
      allowed: false,
      remaining: 0,
      retryAfterMs: 16000,
    });
    expect(await edgeRateLimit('mfa:192.0.2.77', 60000, 3)).toBe(false);
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  }
);
