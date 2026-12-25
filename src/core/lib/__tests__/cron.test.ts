import { getNextCronRun } from '../infra/cron';
import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('getNextCronRun', () => {
  beforeEach(() => {
    // Fix time to 2025-06-15 10:30:00 UTC for deterministic tests
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-06-15T10:30:00Z'));
  });

  it('fixed daily pattern — future time today', () => {
    // 0 15 * * * → today at 15:00 (hasn't passed yet)
    const next = getNextCronRun('0 15 * * *');

    expect(next.getUTCHours()).toBe(15);
    expect(next.getUTCMinutes()).toBe(0);
    expect(next.getUTCDate()).toBe(15); // same day
  });

  it('fixed daily pattern — past time today → schedules tomorrow', () => {
    // 0 3 * * * → 03:00 already passed today
    const next = getNextCronRun('0 3 * * *');

    expect(next.getUTCHours()).toBe(3);
    expect(next.getUTCMinutes()).toBe(0);
    expect(next.getUTCDate()).toBe(16); // tomorrow
  });

  it('fixed daily pattern with minutes', () => {
    // 30 8 * * * → 08:30, already passed
    const next = getNextCronRun('30 8 * * *');

    expect(next.getUTCHours()).toBe(8);
    expect(next.getUTCMinutes()).toBe(30);
    expect(next.getUTCDate()).toBe(16);
  });

  it('step minutes with wildcard hour — */5 * * * *', () => {
    const next = getNextCronRun('*/5 * * * *');
    const expectedMs =
      new Date('2025-06-15T10:30:00Z').getTime() + 5 * 60 * 1000;

    expect(next.getTime()).toBe(expectedMs);
  });

  it('step minutes — */15 * * * *', () => {
    const next = getNextCronRun('*/15 * * * *');
    const expectedMs =
      new Date('2025-06-15T10:30:00Z').getTime() + 15 * 60 * 1000;

    expect(next.getTime()).toBe(expectedMs);
  });

  it('fixed minute with wildcard hour — 0 * * * * (hourly at :00)', () => {
    // Current time is 10:30, next :00 is 11:00
    const next = getNextCronRun('0 * * * *');

    expect(next.getUTCHours()).toBe(11);
    expect(next.getUTCMinutes()).toBe(0);
  });

  it('fixed minute with step hour — 0 */2 * * *', () => {
    const next = getNextCronRun('0 */2 * * *');

    expect(next.toISOString()).toBe('2025-06-15T12:00:00.000Z');
  });

  it('wildcard minute + wildcard hour — every minute', () => {
    const next = getNextCronRun('* * * * *');
    const expectedMs = new Date('2025-06-15T10:30:00Z').getTime() + 60 * 1000;

    expect(next.getTime()).toBe(expectedMs);
  });

  it('falls back to 24h for incomplete patterns', () => {
    const next = getNextCronRun('bad');
    const expectedMs =
      new Date('2025-06-15T10:30:00Z').getTime() + 24 * 60 * 60 * 1000;

    expect(next.getTime()).toBe(expectedMs);
  });

  it('falls back to 24h for unparseable fields', () => {
    const next = getNextCronRun('x y * * *');
    const expectedMs =
      new Date('2025-06-15T10:30:00Z').getTime() + 24 * 60 * 60 * 1000;

    expect(next.getTime()).toBe(expectedMs);
  });

  // 15 June 2025 is a Sunday.
  it.each([
    ['1-59/2 * * * *', '2025-06-15T10:31:00.000Z'],
    ['10,40 * * * *', '2025-06-15T10:40:00.000Z'],
    ['5/15 * * * *', '2025-06-15T10:35:00.000Z'],
    ['*/5 4 * * *', '2025-06-16T04:00:00.000Z'],
    ['0 9-17 * * *', '2025-06-15T11:00:00.000Z'],
    ['0 8 * * 1', '2025-06-16T08:00:00.000Z'],
    ['0 12 * * 7', '2025-06-15T12:00:00.000Z'],
    ['0 0 1 * *', '2025-07-01T00:00:00.000Z'],
    ['0 0 20 * 2', '2025-06-17T00:00:00.000Z'],
    ['30 10 * * *', '2025-06-16T10:30:00.000Z'],
    ['0 0 29 2 *', '2028-02-29T00:00:00.000Z'],
  ])('%s', (pattern, expected) => {
    expect(getNextCronRun(pattern).toISOString()).toBe(expected);
  });

  it.each(['61 * * * *', '*/0 * * * *', '9-3 * * * *', '0 0 31 2 *'])(
    'falls back to 24h for the impossible pattern %s',
    (pattern) => {
      expect(getNextCronRun(pattern).toISOString()).toBe(
        '2025-06-16T10:30:00.000Z'
      );
    }
  );
});
