import { describe, expect, it } from 'vitest';

import { isRollingGrantDue } from '@/core-subscriptions/lib/rolling-token-grants';

describe('elapsed-day grant boundary', () => {
  const now = new Date('2030-03-31T12:00:00.000Z');
  const boundary = new Date(now.getTime() - 30 * 86400000);
  it('counts elapsed days rather than a calendar anniversary', () => {
    expect(isRollingGrantDue(new Date('2030-02-28T12:00:00Z'), now, 30)).toBe(
      true
    );
    expect(isRollingGrantDue(new Date(boundary.getTime() + 1), now, 30)).toBe(
      false
    );
    expect(isRollingGrantDue(boundary, now, 30)).toBe(false);
    expect(isRollingGrantDue(new Date(boundary.getTime() - 1), now, 30)).toBe(
      true
    );
  });
  it('handles absent and future evidence', () => {
    expect(isRollingGrantDue(null, now, 30)).toBe(true);
    expect(isRollingGrantDue(new Date('2031-01-01Z'), now, 30)).toBe(false);
  });
  it.each([0, -1, 1.5, 367, Number.NaN])('rejects invalid days %s', (days) => {
    expect(() => isRollingGrantDue(null, now, days)).toThrow(
      'Invalid rolling grant evidence'
    );
  });
  it('rejects malformed evidence', () => {
    expect(() => isRollingGrantDue(new Date('invalid'), now, 30)).toThrow();
    expect(() => isRollingGrantDue(null, new Date('invalid'), 30)).toThrow();
  });
});
