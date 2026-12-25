import {
  planLocalRetry,
  renewalFailure,
  retryLimitMs,
  retryWindow,
} from '../lib/local-renewal-attempts';
import { expect, it } from 'vitest';

const end = new Date('2026-12-29T18:24:51.000Z');
it('uses calendar days for soft and permanent failures and keeps outages separate', () => {
  const first = planLocalRetry(end, end, 0, 'soft', 10);
  expect(first.retryAt?.toISOString()).toBe('2026-12-30T10:00:00.000Z');
  expect(first.grace?.toISOString()).toBe('2026-12-30T16:00:00.000Z');
  const outage = planLocalRetry(end, end, 2, 'outage', 10);
  expect(outage.failures).toBe(2);
  expect(outage.retryAt?.toISOString()).toBe('2026-12-29T22:24:51.000Z');
  expect(
    planLocalRetry(end, end, 2, 'permanent', 10).retryAt?.toISOString()
  ).toBe('2027-01-03T10:00:00.000Z');
  expect(planLocalRetry(end, end, 2, 'soft', 10).retryAt?.toISOString()).toBe(
    '2027-01-05T10:00:00.000Z'
  );
  for (const reason of ['soft', 'permanent'] as const) {
    expect(planLocalRetry(end, end, 2, reason, 10).grace).toBeNull();
    expect(planLocalRetry(end, end, 3, reason, 10).retryAt).toBeNull();
  }
  expect(planLocalRetry(end, end, 3, 'outage', 10).grace).toBeNull();
  expect(planLocalRetry(end, end, 0, 'revoked', 10).retryAt).toBeNull();
  expect(
    planLocalRetry(
      new Date(end.getTime() + retryLimitMs - 1),
      end,
      0,
      'outage',
      10
    ).retryAt
  ).toBeNull();
});
it('refuses unknown outcomes, early, stale or terminal attempts', () => {
  const attempt = {
    id: crypto.randomUUID(),
    retry_at: new Date(end.getTime() + 4000).toISOString(),
    failures: 1,
  };
  expect(retryWindow(end, end, attempt)).toBeNull();
  expect(retryWindow(end, new Date(attempt.retry_at), attempt)).toBe(
    Date.parse(attempt.retry_at)
  );
  expect(
    retryWindow(end, new Date(Date.parse(attempt.retry_at) + 86400000), attempt)
  ).toBeNull();
  expect(retryWindow(end, end, { ...attempt, retry_at: null })).toBeNull();
  expect(
    renewalFailure.safeParse({
      reference: crypto.randomUUID(),
      subscriptionId: crypto.randomUUID(),
      decisionId: crypto.randomUUID(),
      previousAttemptId: null,
      reason: 'unknown',
      preferredHourUTC: 12,
    }).success
  ).toBe(false);
});
