import { enrolBrowser } from '../enrol-browser';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ask = vi.fn();
const config = vi.fn();
const save = vi.fn();
const existing = vi.fn();
const subscribe = vi.fn();
const register = vi.fn();
const subscription = {
  endpoint: 'https://push.example/1',
  toJSON: () => ({ keys: { p256dh: 'key', auth: 'secret' } }),
};
type Client = Parameters<typeof enrolBrowser>[0];
const client = {
  notifications: {
    deviceConfig: { query: config },
    pushSubscribe: { mutate: save },
  },
} as unknown as Client;
const lock = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  ask.mockResolvedValue('granted');
  config.mockResolvedValue({ binding: 'b'.repeat(64), publicKey: 'AQID' });
  existing.mockResolvedValue(null);
  subscribe.mockResolvedValue(subscription);
  lock.mockImplementation(
    (_name: string, _options: object, work: (held: object | null) => unknown) =>
      work({})
  );
  vi.stubGlobal('Notification', { requestPermission: ask });
  vi.stubGlobal('navigator', {
    serviceWorker: {
      register,
      ready: Promise.resolve({
        pushManager: { getSubscription: existing, subscribe },
      }),
    },
    locks: { request: lock },
  });
});
afterEach(() => vi.unstubAllGlobals());

it('saves this browser for the account that asked', async () => {
  expect(await enrolBrowser(client)).toBe(true);
  expect(subscribe).toHaveBeenCalledWith({
    userVisibleOnly: true,
    applicationServerKey: new Uint8Array([1, 2, 3]),
  });
  expect(save).toHaveBeenCalledWith({
    endpoint: 'https://push.example/1',
    p256dh: 'key',
    auth: 'secret',
    binding: 'b'.repeat(64),
  });
});
it('keeps a present subscription of the browser', async () => {
  existing.mockResolvedValue(subscription);
  expect(await enrolBrowser(client)).toBe(true);
  expect(subscribe).not.toHaveBeenCalled();
});
it('touches nothing after a refused permission', async () => {
  ask.mockResolvedValue('denied');
  expect(await enrolBrowser(client)).toBe(false);
  expect(config).not.toHaveBeenCalled();
  expect(register).not.toHaveBeenCalled();
});
it('throws without a server key, browser keys or the lock of this browser', async () => {
  config.mockResolvedValueOnce({ binding: 'b'.repeat(64), publicKey: null });
  await expect(enrolBrowser(client)).rejects.toThrow('unavailable');
  subscribe.mockResolvedValueOnce({ ...subscription, toJSON: () => ({}) });
  await expect(enrolBrowser(client)).rejects.toThrow('browser keys');
  lock.mockImplementationOnce(
    (_name: string, _options: object, work: (held: object | null) => unknown) =>
      work(null)
  );
  await expect(enrolBrowser(client)).rejects.toThrow('another tab');
  expect(save).not.toHaveBeenCalled();
});
