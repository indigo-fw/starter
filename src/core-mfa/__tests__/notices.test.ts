import { type Notice, notifyAfterCommit } from '../lib/notices';
import { afterEach, expect, it, vi } from 'vitest';

const { error } = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@/core/lib/infra/logger', () => ({ createLogger: () => ({ error }) }));
afterEach(() => {
  vi.useRealTimers();
  error.mockClear();
});
it('delivers once and releases the deadline after a successful enqueue', async () => {
  vi.useFakeTimers();
  const notify = vi.fn<Notice>().mockResolvedValue(undefined);
  await notifyAfterCommit(notify, 'owner', 'enroll');
  expect(notify.mock.calls).toEqual([['owner', 'enroll']]);
  expect(vi.getTimerCount()).toBe(0);
  expect(error).not.toHaveBeenCalled();
});
it('keeps committed recovery results available on host errors without logging sensitive details', async () => {
  const failure = new Error('confidential transport error');
  for (const host of [
    () => {
      throw failure;
    },
    () => Promise.reject(failure),
  ]) {
    await expect(
      notifyAfterCommit(host, 'owner', 'recover')
    ).resolves.toBeUndefined();
  }
  expect(error.mock.calls).toEqual(
    Array(2).fill([
      'Could not confirm account security notice',
      { event: 'recover' },
    ])
  );
});
it('does not strand the only copy of new codes on a stalled or late rejecting queue', async () => {
  vi.useFakeTimers();
  const host = vi
    .fn<Notice>()
    .mockImplementation(
      () =>
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('late')), 4000)
        )
    );
  const response = notifyAfterCommit(host, 'owner', 'rotate');
  await vi.advanceTimersByTimeAsync(3000);
  await expect(response).resolves.toBeUndefined();
  await vi.advanceTimersByTimeAsync(1000);
  expect(error.mock.calls).toEqual([
    ['Could not confirm account security notice', { event: 'rotate' }],
  ]);
  expect(host).toHaveBeenCalledTimes(1);
});
