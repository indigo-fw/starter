// @vitest-environment node
import { openPresence, presenceConfig } from '../lib/ws-presence';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
function config(name: string) {
  vi.stubEnv('WS_PRESENCE_NODE', name);
  vi.stubEnv('WS_PRESENCE_NODES', 'b,a');
  vi.stubEnv('WS_PRESENCE_SECRET', 'ac'.repeat(32));
  const value = presenceConfig();
  if (!value) throw Error('Missing config');
  return value;
}
function hub() {
  const listeners = new Set<(data: string) => void>();
  const wires: string[] = [];
  return {
    wires,
    listeners,
    ready: () => true,
    listen: async (_topic: string, receive: (data: string) => void) => {
      listeners.add(receive);
      return () => listeners.delete(receive);
    },
    publish: async (_topic: string, data: string) => {
      wires.push(data);
      for (const fn of listeners) fn(data);
      return listeners.size;
    },
  };
}
it('requires a complete distinct roster and a separate key', () => {
  expect(config('a').nodes).toEqual(['a', 'b']);
  for (const nodes of ['a', 'b,b', 'b,c', 'a,a,b', 'a, b', 'a,b,']) {
    vi.stubEnv('WS_PRESENCE_NODES', nodes);
    expect(presenceConfig()).toBeNull();
  }
  config('a');
  vi.stubEnv('WS_PRESENCE_SECRET', 'short');
  expect(presenceConfig()).toBeNull();
});
it('requires all distinct socket servers, checks the exact channel and hides identifiers', async () => {
  const bus = hub();
  const a = await openPresence(config('a'), bus, () => false);
  const ask = () => a.absent('private-user', 'chat:secret');
  expect(await ask()).toBe(false);
  let remote: boolean | null = true;
  const b = await openPresence(config('b'), bus, (uid, ch) =>
    uid === 'private-user' && ch === 'chat:secret' ? remote : false
  );
  expect(await ask()).toBe(false);
  expect(await a.absent('private-user', 'chat:other')).toBe(true);
  remote = null;
  expect(await ask()).toBe(false);
  remote = false;
  expect(await ask()).toBe(true);
  expect(bus.wires.join('')).not.toMatch(/private-user|chat:secret/);
  const extra = await openPresence(config('a'), bus, () => false);
  expect(await ask()).toBe(false);
  extra.close();
  b.close();
  const duplicate = await openPresence(config('a'), bus, () => false);
  expect(await ask()).toBe(false);
  duplicate.close();
  a.close();
  expect(bus.listeners.size).toBe(0);
});
it('rejects stale frames, corruption, missing replies, lost transport and shutdown during a probe', async () => {
  vi.useFakeTimers();
  const bus = hub();
  const a = await openPresence(config('a'), bus, () => false);
  const b = await openPresence(config('b'), bus, () => false);
  const ask = () => a.absent('user', 'chat:one');
  expect(await ask()).toBe(true);
  const replay = bus.wires.slice();
  b.close();
  bus.listeners.add(() => {});
  const stale = ask();
  for (const receive of bus.listeners)
    for (const wire of replay.slice(1)) {
      receive(wire);
      receive('corrupted' + wire);
    }
  await vi.advanceTimersByTimeAsync(501);
  expect(await stale).toBe(false);
  const pending = ask();
  a.close();
  expect(await pending).toBe(false);
  expect(await ask()).toBe(false);
  const down = await openPresence(
    config('a'),
    {
      ...bus,
      publish: async () => {
        throw Error('offline');
      },
    },
    () => false
  );
  expect(await down.absent('u', 'chat:c')).toBe(false);
  down.close();
  expect(vi.getTimerCount()).toBe(0);
});

it('requires a separate foreground answer from every peer, including this node', async () => {
  const bus = hub();
  let local = false;
  let remote: boolean | null = true;
  const a = await openPresence(
    config('a'),
    bus,
    () => false,
    () => local
  );
  const b = await openPresence(
    config('b'),
    bus,
    () => false,
    (uid) => (uid === 'member' ? remote : null)
  );
  const check = () => a.absent('member', null);
  expect(await check()).toBe(false);
  expect(await a.absent('member', 'chat:one')).toBe(true);
  remote = null;
  expect(await check()).toBe(false);
  remote = false;
  expect(await check()).toBe(true);
  local = true;
  expect(await check()).toBe(false);
  local = false;
  b.close();
  const unsupported = await openPresence(config('b'), bus, () => false);
  expect(await check()).toBe(false);
  expect(bus.wires.join('')).not.toContain('member');
  unsupported.close();
  a.close();
});
