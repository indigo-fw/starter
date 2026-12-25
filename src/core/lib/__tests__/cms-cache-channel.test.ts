import { cmsCacheChannel } from '../content/cms-cache-channel';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';

const connections = vi.hoisted(() => ({
  getSubscriber: vi.fn(),
  getPublisher: vi.fn(),
}));
vi.mock('@/core/lib/infra/redis', () => connections);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});
function fixture() {
  vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:51889');
  const socket = Object.assign(new EventEmitter(), {
    subscribe: vi.fn().mockResolvedValue(1),
  });
  const publish = vi.fn().mockResolvedValue(1);
  connections.getSubscriber.mockReturnValue(socket);
  connections.getPublisher.mockReturnValue({ publish });
  const clear = vi.fn();
  const sync = cmsCacheChannel('example', clear);
  return { sync, socket, publish, clear };
}
it('blocks fills across a reconnect and discards late subscription acknowledgements', async () => {
  const { sync, socket, clear } = fixture();
  let resolve: () => void = () => {};
  socket.subscribe.mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      })
  );
  expect(sync.writable()).toBe(false);
  const pending = sync.start();
  await vi.waitFor(() => expect(socket.subscribe).toHaveBeenCalledOnce());
  socket.emit('ready');
  expect(socket.subscribe).toHaveBeenCalledOnce();
  socket.emit('close');
  expect(clear).toHaveBeenCalledOnce();
  resolve();
  await pending;
  expect(sync.writable()).toBe(false);
  socket.emit('ready');
  await vi.waitFor(() => expect(sync.writable()).toBe(true));
  expect(socket.subscribe).toHaveBeenCalledTimes(2);
  expect(clear).toHaveBeenCalledTimes(2);
  socket.emit('message', 'other');
  expect(clear).toHaveBeenCalledTimes(2);
  socket.emit('message', 'example');
  expect(clear).toHaveBeenCalledTimes(3);
  expect(socket.listenerCount('message')).toBe(1);
});
it('keeps caching disabled on a failed subscription and recovers on the next ready event', async () => {
  const { sync, socket, publish } = fixture();
  socket.subscribe.mockRejectedValueOnce(Error('offline'));
  await sync.start();
  expect(sync.writable()).toBe(false);
  sync.broadcast();
  await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('example', '1'));
  socket.emit('ready');
  await vi.waitFor(() => expect(sync.writable()).toBe(true));
  socket.emit('close');
  expect(sync.writable()).toBe(false);
});
it('preserves local-only caching without a configured server', async () => {
  vi.stubEnv('REDIS_URL', '');
  connections.getSubscriber.mockReturnValue(null);
  const clear = vi.fn();
  const sync = cmsCacheChannel('offline', clear);
  await sync.start();
  sync.broadcast();
  expect(clear).toHaveBeenCalledOnce();
  expect(sync.writable()).toBe(true);
});

it('announces edits even while subscribing and coalesces writes during an outage', async () => {
  const { sync, publish, socket } = fixture();
  socket.subscribe.mockImplementation(() => new Promise<void>(() => {}));
  let release: () => void = () => {};
  publish.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      })
  );
  sync.broadcast();
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
  for (let i = 0; i < 1000; i++) sync.broadcast();
  expect(publish).toHaveBeenCalledOnce();
  release();
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
  expect(sync.writable()).toBe(false);
});
it('retries one refused notification after the publisher reconnects', async () => {
  const { sync, publish } = fixture();
  const publisher = Object.assign(new EventEmitter(), { publish });
  connections.getPublisher.mockReturnValue(publisher);
  publish.mockRejectedValueOnce(Error('connection interrupted'));
  await sync.start();
  sync.broadcast();
  await Promise.resolve();
  publisher.emit('ready');
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
  publisher.emit('ready');
  expect(publish).toHaveBeenCalledTimes(2);
});
