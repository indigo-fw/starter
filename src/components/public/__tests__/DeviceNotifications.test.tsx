// @vitest-environment jsdom
import { DeviceNotifications } from '../DeviceNotifications';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  session: 'a',
  pending: false,
  error: false,
  query: vi.fn(),
  status: vi.fn(),
  save: vi.fn(),
  remove: vi.fn(),
  permission: vi.fn(),
  register: vi.fn(),
  existing: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: {
      user: { id: 'fixture' },
      session: { id: m.session, userId: 'fixture' },
    },
    isPending: m.pending,
    error: m.error,
  }),
}));
vi.mock('@/lib/trpc/client', () => {
  const client = {
    notifications: {
      deviceConfig: { query: m.query },
      pushDeviceStatus: { mutate: m.status },
      pushSubscribe: { mutate: m.save },
      pushUnsubscribe: { mutate: m.remove },
    },
  };
  return { trpc: { useUtils: () => ({ client }) } };
});
const copy = {
  title: 'Browser alerts',
  hint: 'Generic',
  enable: 'Enable',
  disable: 'Disable',
  off: 'Off',
  on: 'On',
  busy: 'Busy',
  denied: 'Blocked',
  retry: 'Retry',
  failed: 'Failed',
};
const sub = {
  endpoint: 'https://fcm.googleapis.com/push/test',
  toJSON: () => ({ keys: { auth: 'auth', p256dh: 'key' } }),
  unsubscribe: m.unsubscribe,
};
const settings = { available: true, publicKey: 'YWJj', binding: 'first' };
const registrationId = '88888888-0000-4000-8000-111111111111';
const registered = { subscribed: true, registrationId };
const view = <DeviceNotifications copy={copy} />;
beforeEach(() => {
  m.session = 'a';
  m.pending = false;
  m.error = false;
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', {
    permission: 'default',
    requestPermission: m.permission.mockResolvedValue('granted'),
  });
  const registration = {
    pushManager: {
      getSubscription: m.existing.mockResolvedValue(null),
      subscribe: m.subscribe.mockImplementation(async () => {
        m.existing.mockResolvedValue(sub);
        return sub;
      }),
    },
  };
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      getRegistration: vi.fn().mockResolvedValue(registration),
      register: m.register,
      ready: Promise.resolve(registration),
    },
  });
  m.query.mockResolvedValue(settings);
  m.status.mockResolvedValue({ subscribed: false });
  m.save.mockResolvedValue({ success: true, registrationId });
  m.unsubscribe.mockResolvedValue(true);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'serviceWorker');
  Reflect.deleteProperty(navigator, 'locks');
});
it('does not request permission until a click and checks this device when turning off', async () => {
  render(view);
  const enable = await screen.findByText('Enable');
  expect(m.permission).not.toHaveBeenCalled();
  expect(m.register).not.toHaveBeenCalled();
  fireEvent.click(enable);
  await screen.findByText('On');
  const credentials = {
    endpoint: sub.endpoint,
    auth: 'auth',
    p256dh: 'key',
    binding: 'first',
  };
  expect(m.save).toHaveBeenCalledExactlyOnceWith(credentials);
  m.existing.mockResolvedValue(sub);
  fireEvent.click(screen.getByText('Disable'));
  await screen.findByText('Off');
  expect(m.remove).toHaveBeenCalledExactlyOnceWith({
    ...credentials,
    registrationId,
  });
  expect(m.unsubscribe).toHaveBeenCalledOnce();
});
it('leaves a shared subscription alone on mount and on account conflict', async () => {
  m.existing.mockResolvedValue(sub);
  m.save.mockRejectedValueOnce(Error('conflict'));
  render(view);
  await screen.findByText('Off');
  expect(m.status).toHaveBeenCalledOnce();
  expect(m.save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Enable'));
  await screen.findByText('Failed');
  expect(m.unsubscribe).not.toHaveBeenCalled();
  expect(m.subscribe).not.toHaveBeenCalled();
  expect(m.remove).not.toHaveBeenCalled();
});
it('does not enroll after the session changes while permission is pending', async () => {
  m.query
    .mockResolvedValueOnce(settings)
    .mockResolvedValue({ ...settings, binding: 'second' });
  render(view);
  fireEvent.click(await screen.findByText('Enable'));
  await screen.findByText('Failed');
  expect(m.register).not.toHaveBeenCalled();
  expect(m.save).not.toHaveBeenCalled();
});
it('allows removal while sending is paused, retaining local subscription on server failure', async () => {
  m.query.mockResolvedValue({ ...settings, publicKey: null });
  m.existing.mockResolvedValue(sub);
  m.status.mockResolvedValueOnce(registered).mockResolvedValueOnce(registered);
  m.remove.mockRejectedValueOnce(Error('offline'));
  render(view);
  fireEvent.click(await screen.findByText('Disable'));
  await screen.findByText('Failed');
  expect(m.unsubscribe).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Retry'));
  fireEvent.click(await screen.findByText('Disable'));
  await waitFor(() => expect(m.unsubscribe).toHaveBeenCalledOnce());
  expect(screen.queryByText('Enable')).toBeNull();
});
it('does not repeatedly prompt a browser that declined permission', async () => {
  m.permission.mockResolvedValue('denied');
  render(view);
  fireEvent.click(await screen.findByText('Enable'));
  await screen.findByText('Blocked');
  expect(m.save).not.toHaveBeenCalled();
  expect(m.register).not.toHaveBeenCalled();
});
it('leaves the browser subscription alone if accounts change while removal is pending', async () => {
  m.existing.mockResolvedValue(sub);
  m.status.mockResolvedValueOnce(registered);
  let finish = () => {};
  m.remove.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    })
  );
  const { rerender } = render(view);
  fireEvent.click(await screen.findByText('Disable'));
  await waitFor(() => expect(m.remove).toHaveBeenCalledOnce());
  m.session = 'b';
  m.query.mockResolvedValue({ ...settings, binding: 'second' });
  rerender(<DeviceNotifications copy={copy} />);
  await screen.findByText('Off');
  finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(m.unsubscribe).not.toHaveBeenCalled();
  expect(m.remove).toHaveBeenCalledOnce();
});
it('does not silently replace a previously observed subscription that disappeared during setup', async () => {
  m.existing.mockResolvedValueOnce(sub).mockResolvedValue(null);
  render(view);
  fireEvent.click(await screen.findByText('Enable'));
  await screen.findByText('Failed');
  expect(m.subscribe).not.toHaveBeenCalled();
  expect(m.save).not.toHaveBeenCalled();
});

it('refuses removal if the browser rotated keys on the same endpoint', async () => {
  m.existing.mockResolvedValueOnce(sub).mockResolvedValue({
    ...sub,
    toJSON: () => ({ keys: { auth: 'rotated', p256dh: 'key' } }),
  });
  m.status.mockResolvedValue(registered);
  render(view);
  fireEvent.click(await screen.findByText('Disable'));
  await screen.findByText('Failed');
  expect(m.remove).not.toHaveBeenCalled();
  expect(m.unsubscribe).not.toHaveBeenCalled();
});

it.each(['session', 'rotated', 'removed'] as const)(
  'does not unsubscribe a replacement after server removal when the browser changed (%s)',
  async (reason) => {
    m.existing.mockResolvedValue(sub);
    m.status.mockResolvedValueOnce(registered);
    m.remove.mockImplementationOnce(async () => {
      if (reason === 'session')
        m.query.mockResolvedValue({ ...settings, binding: 'new' });
      if (reason === 'rotated')
        m.existing.mockResolvedValue({
          ...sub,
          toJSON: () => ({ keys: { auth: 'rotated', p256dh: 'key' } }),
        });
      if (reason === 'removed') m.existing.mockResolvedValue(null);
    });
    render(view);
    fireEvent.click(await screen.findByText('Disable'));
    await screen.findByText(reason === 'session' ? 'Failed' : 'Off');
    expect(m.unsubscribe).not.toHaveBeenCalled();
    expect(m.remove).toHaveBeenCalledTimes(1);
    expect(m.save).not.toHaveBeenCalled();
  }
);
it('does not submit rotated device details while the browser is subscribing', async () => {
  m.subscribe.mockImplementationOnce(async () => {
    m.existing.mockResolvedValue({
      ...sub,
      endpoint: sub.endpoint + '-rotated',
    });
    return sub;
  });
  render(view);
  fireEvent.click(await screen.findByText('Enable'));
  await screen.findByText('Failed');
  expect(m.save).not.toHaveBeenCalled();
  expect(m.unsubscribe).not.toHaveBeenCalled();
});
it('does not report success for a device that disappeared during registration', async () => {
  m.save.mockImplementationOnce(async () => {
    m.existing.mockResolvedValue(null);
  });
  render(view);
  fireEvent.click(await screen.findByText('Enable'));
  await screen.findByText('Failed');
  expect(m.save).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('Retry'));
  await screen.findByText('Off');
  expect(m.save).toHaveBeenCalledTimes(1);
  expect(m.permission).toHaveBeenCalledTimes(1);
});
it.each(['pending', 'error'] as const)(
  'discards the enrollment if the session becomes %s during approval',
  async (field) => {
    const decision = Promise.withResolvers<string>();
    m.permission.mockReturnValueOnce(decision.promise);
    const rendered = render(view);
    const enable = await screen.findByText('Enable');
    fireEvent.click(enable);
    m[field] = true;
    rendered.rerender(<DeviceNotifications copy={copy} />);
    decision.resolve('granted');
    await decision.promise;
    expect(screen.queryByText('Browser alerts')).toBeNull();
    expect(m.register).not.toHaveBeenCalled();
    expect(m.save).not.toHaveBeenCalled();
  }
);

it('does not unsubscribe the same device if a second tab renewed it after server removal', async () => {
  m.existing.mockResolvedValue(sub);
  m.status.mockResolvedValue(registered);
  render(view);
  fireEvent.click(await screen.findByText('Disable'));
  await waitFor(() => expect(m.status).toHaveBeenCalledTimes(3));
  await screen.findByText('On');
  expect(m.unsubscribe).not.toHaveBeenCalled();
  expect(m.remove).toHaveBeenCalledTimes(1);
  expect(m.save).not.toHaveBeenCalled();
});

it('reloads a replacement registration without replaying the old removal', async () => {
  m.existing.mockResolvedValue(sub);
  const replacement = '88888888-0000-4000-8000-222222222222';
  m.status
    .mockResolvedValueOnce(registered)
    .mockResolvedValueOnce({ subscribed: true, registrationId: replacement });
  m.remove.mockRejectedValueOnce(Error('Conflict'));
  render(view);
  fireEvent.click(await screen.findByText('Disable'));
  await screen.findByText('Failed');
  expect(m.remove).toHaveBeenCalledWith(
    expect.objectContaining({ registrationId })
  );
  expect(m.unsubscribe).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Retry'));
  const disable = await screen.findByText('Disable');
  expect(m.remove).toHaveBeenCalledTimes(1);
  fireEvent.click(disable);
  await screen.findByText('Off');
  expect(m.remove).toHaveBeenLastCalledWith(
    expect.objectContaining({ registrationId: replacement })
  );
});
it('does not offer removal without a current registration receipt', async () => {
  m.existing.mockResolvedValue(sub);
  m.status.mockResolvedValueOnce({ subscribed: true });
  render(view);
  await screen.findByText('Failed');
  expect(m.remove).not.toHaveBeenCalled();
  expect(m.unsubscribe).not.toHaveBeenCalled();
});

it.each(['enable', 'disable'])(
  'does not queue the %s action behind another tab',
  async (action) => {
    const request = vi.fn(
      async (
        _key: string,
        _options: unknown,
        run: (lock: null) => Promise<void>
      ) => run(null)
    );
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request },
    });
    if (action === 'disable') {
      m.existing.mockResolvedValue(sub);
      m.status.mockResolvedValue(registered);
    }
    render(view);
    fireEvent.click(
      await screen.findByText(action === 'disable' ? 'Disable' : 'Enable')
    );
    await screen.findByText('Failed');
    expect(request).toHaveBeenCalledWith(
      'indigo:device-notifications',
      { ifAvailable: true },
      expect.any(Function)
    );
    expect(m.remove).not.toHaveBeenCalled();
    expect(m.register).not.toHaveBeenCalled();
    expect(m.save).not.toHaveBeenCalled();
    expect(m.unsubscribe).not.toHaveBeenCalled();
  }
);
