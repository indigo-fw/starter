import { beforeEach, expect, it, vi } from 'vitest';

import { sendNotification } from '@/server/lib/notifications';

const state = vi.hoisted(() => ({
  push: vi.fn<() => Promise<void>>(),
  insert: vi.fn(async () => [{ id: 'synthetic-notification' }]),
}));
vi.mock('@/server/db', () => ({
  db: { insert: () => ({ values: () => ({ returning: state.insert }) }) },
}));
vi.mock('@/server/db/schema', () => ({ saasNotifications: {}, member: {} }));
vi.mock('@/server/lib/ws', () => ({ sendToUser: vi.fn() }));
vi.mock('@/core/lib/push/web-push', () => ({ sendPushToUser: state.push }));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ error: vi.fn() }),
}));

beforeEach(() => vi.clearAllMocks());
it('retains the stored notification and handles a rejected optional push promise before allowing later delivery', async () => {
  state.push
    .mockRejectedValueOnce(new Error('Optional push unavailable'))
    .mockResolvedValue(undefined);
  sendNotification({
    userId: crypto.randomUUID(),
    title: 'Subscription activated',
    body: 'Synthetic',
  });
  await vi.waitFor(() => expect(state.push).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 10));
  sendNotification({
    userId: crypto.randomUUID(),
    title: 'Next notification',
    body: 'Synthetic',
  });
  await vi.waitFor(() => expect(state.push).toHaveBeenCalledTimes(2));
  expect(state.insert).toHaveBeenCalledTimes(2);
});

const configured = vi.hoisted(() => vi.fn());
vi.mock('../push-devices', () => ({ notifyDevices: configured }));
it('keeps private details in the inbox when the configured sender rejects', async () => {
  vi.stubEnv('VAPID_PUBLIC_KEY', 'synthetic');
  try {
    configured.mockRejectedValueOnce(new Error('delivery failed'));
    const userId = crypto.randomUUID();
    sendNotification({
      userId,
      title: 'Private',
      body: 'Private',
      actionUrl: '/private',
    });
    await vi.waitFor(() =>
      expect(configured).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ insert: expect.any(Function) }),
        userId
      )
    );
    expect(state.insert).toHaveBeenCalledTimes(1);
    expect(state.push).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it('never falls back to a general push for topic alerts even without an enabled sender', async () => {
  const userId = crypto.randomUUID();
  sendNotification({
    userId,
    title: 'Private',
    body: 'Private',
    pushTopic: 'reply_push',
  });
  await vi.waitFor(() =>
    expect(configured).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ insert: expect.any(Function) }),
      userId,
      'reply_push'
    )
  );
  expect(state.push).not.toHaveBeenCalled();
});
