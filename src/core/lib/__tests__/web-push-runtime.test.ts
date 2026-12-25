import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ configure: vi.fn(), errors: vi.fn() }));
vi.mock('web-push', () => ({ setVapidDetails: state.configure }));
vi.mock('@/lib/env', () => {
  throw new Error('Next-only environment must not load in a worker');
});
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: state.errors, warn: vi.fn() }),
}));
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('VAPID_PUBLIC_KEY', '');
  vi.stubEnv('VAPID_PRIVATE_KEY', '');
  vi.stubEnv('VAPID_SUBJECT', '');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000');
});
afterEach(() => vi.unstubAllEnvs());
it('does not load Next-only configuration, a provider or storage when optional push keys are absent', async () => {
  const push = await import('@/core/lib/push/web-push');
  expect(await push.isPushEnabled()).toBe(false);
  await expect(
    push.sendPushToUser(crypto.randomUUID(), {
      title: 'Subscription active',
      body: 'Synthetic',
    })
  ).resolves.toBeUndefined();
  expect(state.configure).not.toHaveBeenCalled();
});
it('initializes configured worker push once for concurrent callers with the existing default subject', async () => {
  vi.stubEnv('VAPID_PUBLIC_KEY', 'synthetic-public');
  vi.stubEnv('VAPID_PRIVATE_KEY', 'synthetic-private');
  state.configure.mockImplementation(() => {});
  const push = await import('@/core/lib/push/web-push');
  expect(
    await Promise.all([push.isPushEnabled(), push.isPushEnabled()])
  ).toEqual([true, true]);
  expect(state.configure).toHaveBeenCalledExactlyOnceWith(
    'mailto:admin@localhost',
    'synthetic-public',
    'synthetic-private'
  );
});
it('logs a failed initialization and permits an explicit later retry without an unhandled rejection', async () => {
  vi.stubEnv('VAPID_PUBLIC_KEY', 'synthetic-public');
  vi.stubEnv('VAPID_PRIVATE_KEY', 'synthetic-private');
  vi.stubEnv('VAPID_SUBJECT', 'mailto:synthetic@example.invalid');
  state.configure
    .mockImplementationOnce(() => {
      throw new Error('Temporary push setup failure');
    })
    .mockImplementation(() => {});
  const push = await import('@/core/lib/push/web-push');
  expect(await push.isPushEnabled()).toBe(false);
  expect(state.errors).toHaveBeenCalledTimes(1);
  expect(await push.isPushEnabled()).toBe(true);
  expect(state.configure).toHaveBeenLastCalledWith(
    'mailto:synthetic@example.invalid',
    'synthetic-public',
    'synthetic-private'
  );
});
