import {
  PROBE_MS,
  createProbePool,
  getHealthAction,
  healthAnswer,
  healthWindow,
  registerHealthAction,
} from '../api/health-actions';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.useRealTimers());

it('knows only registered names and keeps the latest registration', async () => {
  expect(getHealthAction('toString')).toBeUndefined();
  registerHealthAction('synthetic', async () => healthAnswer({ status: 'ok' }));
  registerHealthAction('synthetic', async () =>
    healthAnswer({ status: 'error' })
  );
  const response = await getHealthAction('synthetic')!(new URLSearchParams());
  expect(response.status).toBe(503);
  expect(response.headers.get('cache-control')).toBe('no-store');
});

it.each([
  ['', 3],
  ['n=x', 3],
  ['n=0', 1],
  ['n=5', 5],
  ['n=99', 10],
])('reads the window from %j', (query, expected) =>
  expect(healthWindow(new URLSearchParams(query))).toBe(expected)
);

it('shares an answer until it expires, forgets a failure and stays bounded', async () => {
  vi.useFakeTimers();
  const shared = createProbePool();
  const run = vi.fn().mockResolvedValue('up');
  await Promise.all([shared('a', run), shared('a', run)]);
  expect(run).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(PROBE_MS);
  await shared('a', run);
  expect(run).toHaveBeenCalledTimes(2);

  const failing = vi.fn().mockRejectedValue(new Error('down'));
  for (let at = 0; at < 2; at++)
    await expect(shared('b', failing)).rejects.toThrow('down');
  expect(failing).toHaveBeenCalledTimes(2);

  for (let at = 0; at < 500; at++) await shared('key' + at, async () => at);
  await shared('a', run);
  expect(run).toHaveBeenCalledTimes(3);
  // Another pool is not affected by the keys of this one.
  const other = createProbePool();
  await other('a', run);
  await shared('a', run);
  expect(run).toHaveBeenCalledTimes(4);
});
