// @vitest-environment node
import {
  confirmedViewerAbsence,
  initWebSocketServer,
  isSocketConnectionOpen,
  localViewerPresence,
  shutdownWebSocket,
} from '../lib/ws';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, Server } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Static, like ws.ts's own import: a dynamic import after the resetModules()
// test above would see a fresh scope instance and never the socket's brand.
import { getScope } from '@/core/lib/infra/scope';

vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));
const access = vi.hoisted(() => vi.fn());
vi.mock('@/server/db/schema/auth', () => ({
  user: { id: 'id', role: 'role', banned: 'banned' },
}));
vi.mock('@/server/db', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: access }) }) }),
  },
}));
const relay = vi.hoisted(() => ({
  getSubscriber: vi.fn(
    () =>
      null as (EventEmitter & { subscribe: ReturnType<typeof vi.fn> }) | null
  ),
  getPublisher: vi.fn(
    () => null as { publish: ReturnType<typeof vi.fn> } | null
  ),
}));
vi.mock('@/core/lib/infra/redis', () => relay);
vi.mock('@/server/db/schema/organization', () => ({ member: {} }));
const hookState = vi.hoisted(() => ({
  run: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/core/lib/module/module-hooks', () => ({
  authorizeChannel: vi.fn().mockResolvedValue(false),
  runHook: hookState.run,
}));

// Auth that stays pending until the test releases it — the window in which
// the raw upgrade socket has no owner yet.
const authState = vi.hoisted(() => {
  const state = {
    release: (_userId: string | null): void => {},
    markCalled: (): void => {},
    called: Promise.resolve(),
  };
  state.called = new Promise<void>((resolve) => {
    state.markCalled = resolve;
  });
  return state;
});
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      getSession: () =>
        new Promise((resolve) => {
          authState.release = (userId) =>
            resolve(userId ? { user: { id: userId } } : null);
          authState.markCalled();
        }),
    },
  },
}));

function fakeUpgradeRequest(): IncomingMessage {
  return {
    url: '/ws',
    method: 'GET',
    headers: {
      host: 'localhost',
      cookie: 'better-auth.session_token=abc',
      upgrade: 'websocket',
      connection: 'Upgrade',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'sec-websocket-version': '13',
    },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as IncomingMessage;
}

describe('WS upgrade handler', () => {
  afterEach(async () => {
    await shutdownWebSocket();
  });

  it('owns socket errors while authentication is still pending', async () => {
    // The vitest network guard denies real TCP, so drive the 'upgrade' event
    // directly: the handler only needs the request, a Duplex and the head.
    const server = new EventEmitter() as unknown as Server;
    initWebSocketServer(server);

    const socket = new PassThrough();
    expect(socket.listenerCount('error')).toBe(0);
    server.emit('upgrade', fakeUpgradeRequest(), socket, Buffer.alloc(0));
    await authState.called;

    // Mid-await: a client reset arrives as 'error' on the bare socket. With no
    // listener, EventEmitter throws → uncaughtException → server.ts exits.
    expect(socket.listenerCount('error')).toBeGreaterThan(0);
    expect(() =>
      socket.emit('error', new Error('read ECONNRESET'))
    ).not.toThrow();
    expect(socket.destroyed).toBe(true);

    // Auth completing afterwards must not blow up on the dead socket either.
    authState.release(null);
    await new Promise((r) => setImmediate(r));
    expect(socket.destroyed).toBe(true);
  });
});

describe('WS site boundary', () => {
  afterEach(async () => {
    await shutdownWebSocket();
    const { setRegisteredSites } = await import('@/core/lib/site/registry');
    setRegisteredSites(null);
  });
  it('refuses an upgrade from an unregistered host before authentication', async () => {
    const { setRegisteredSites } = await import('@/core/lib/site/registry');
    setRegisteredSites([
      { id: 'alpha', name: 'Alpha', origins: ['http://alpha.test'] },
    ]);
    const server = new EventEmitter() as unknown as Server;
    initWebSocketServer(server);
    const socket = new PassThrough();
    const written: string[] = [];
    socket.on('data', (chunk: Buffer) => written.push(chunk.toString()));
    const request = fakeUpgradeRequest();
    request.headers.host = 'evil.test';
    server.emit('upgrade', request, socket, Buffer.alloc(0));
    await new Promise((r) => setTimeout(r, 20));
    expect(written.join('')).toContain('421 Misdirected Request');
    expect(socket.destroyed).toBe(true);
  });
  it('refuses a foreign page origin even on a registered host', async () => {
    const { setRegisteredSites } = await import('@/core/lib/site/registry');
    setRegisteredSites([
      { id: 'alpha', name: 'Alpha', origins: ['http://alpha.test'] },
    ]);
    const server = new EventEmitter() as unknown as Server;
    initWebSocketServer(server);
    const socket = new PassThrough();
    const written: string[] = [];
    socket.on('data', (chunk: Buffer) => written.push(chunk.toString()));
    const request = fakeUpgradeRequest();
    request.headers.host = 'alpha.test';
    request.headers.origin = 'http://evil.test';
    server.emit('upgrade', request, socket, Buffer.alloc(0));
    await new Promise((r) => setTimeout(r, 20));
    expect(written.join('')).toContain('403 Forbidden');
    expect(socket.destroyed).toBe(true);
  });
});

describe('WS process-local registry across module graphs', () => {
  afterEach(async () => {
    await shutdownWebSocket();
  });
  it('uses only fresh reports from the authenticated tabs, independent of chat subscriptions', async () => {
    const uid = 'synthetic-user';
    expect(localViewerPresence(uid)).toBeNull();
    const instance = initWebSocketServer(
      new EventEmitter() as unknown as Server
    );
    const open = (channels: string[]) => {
      const client = Object.assign(new EventEmitter(), {
        readyState: 1,
        bufferedAmount: 0,
        userId: uid,
        channels: new Set(channels),
        remoteIp: '127.0.0.1',
        msgTimestamps: [] as number[],
        isAlive: true,
        send: vi.fn(),
        terminate: vi.fn(),
        ping: vi.fn(),
      });
      instance.emit('connection', client);
      return {
        report(visible: unknown, extra = {}) {
          client.emit(
            'message',
            Buffer.from(JSON.stringify({ type: 'viewing', visible, ...extra })),
            false
          );
        },
        close: () => client.emit('close'),
      };
    };
    expect(localViewerPresence(uid)).toBe(false);
    const chat = open(['chat:one']);
    chat.report('false');
    chat.report(false, { userId: 'other' });
    expect(localViewerPresence(uid)).toBeNull();
    chat.report(false);
    expect(localViewerPresence(uid)).toBe(false);
    expect(await confirmedViewerAbsence(uid)).toBe(false);
    const account = open([]);
    expect(localViewerPresence(uid)).toBeNull();
    account.report(true);
    expect(localViewerPresence(uid)).toBe(true);
    expect(localViewerPresence('other')).toBe(false);
    account.close();
    expect(localViewerPresence(uid)).toBe(false);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 150001);
    try {
      expect(localViewerPresence(uid)).toBeNull();
      chat.report(true);
      expect(localViewerPresence(uid)).toBe(true);
    } finally {
      clock.mockRestore();
      chat.close();
    }
    expect(localViewerPresence(uid)).toBe(false);
  });

  it('delivers route broadcasts to custom-server sockets and evicts closed sockets', async () => {
    const server = new EventEmitter() as unknown as Server;
    const instance = initWebSocketServer(server);
    const client = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      userId: 'synthetic-user',
      channels: new Set(['chat:synthetic-conversation']),
      remoteIp: '127.0.0.1',
      msgTimestamps: [] as number[],
      isAlive: true,
      send: vi.fn(),
      terminate: vi.fn(),
      ping: vi.fn(),
    });
    instance.emit('connection', client);
    client.send.mockClear();
    vi.resetModules();
    const routeModule = await import('../lib/ws');
    expect(routeModule.getWss()).toBe(instance);
    const viewing = () =>
      routeModule.localChannelPresence(
        'synthetic-user',
        'chat:synthetic-conversation'
      );
    expect(viewing()).toBe(true);
    expect(
      routeModule.localChannelPresence('other', 'chat:synthetic-conversation')
    ).toBe(false);
    expect(
      routeModule.localChannelPresence('synthetic-user', 'chat:other')
    ).toBe(false);
    routeModule.broadcastToChannel(
      'chat:synthetic-conversation',
      'conv_status',
      { historyVersion: 1 }
    );
    expect(client.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(client.send.mock.calls[0]?.[0] as string)).toEqual({
      type: 'conv_status',
      channel: 'chat:synthetic-conversation',
      payload: { historyVersion: 1 },
    });
    routeModule.broadcastToChannel(
      'chat:foreign-conversation',
      'conv_status',
      {}
    );
    expect(client.send).toHaveBeenCalledTimes(1);
    client.emit('close');
    client.emit('close');
    routeModule.broadcastToChannel(
      'chat:synthetic-conversation',
      'conv_status',
      {}
    );
    expect(client.send).toHaveBeenCalledTimes(1);
    expect(viewing()).toBe(false);
    await routeModule.shutdownWebSocket();
    expect(viewing()).toBeNull();
    expect(routeModule.getWss()).toBeNull();
  });
});

describe('Redis broadcast delivery', () => {
  afterEach(async () => {
    relay.getSubscriber.mockReturnValue(null);
    relay.getPublisher.mockReturnValue(null);
    await shutdownWebSocket();
  });
  it('delivers once across route bundles, accepts peers and rejects mismatched routing', async () => {
    const sub = Object.assign(new EventEmitter(), {
      subscribe: vi.fn().mockResolvedValue(1),
    });
    const other = vi.fn();
    sub.on('message', other);
    const publish = vi.fn(async (topic: string, contents: string) => {
      sub.emit('message', topic, contents);
    });
    relay.getSubscriber.mockReturnValue(sub);
    relay.getPublisher.mockReturnValue({ publish });
    const instance = initWebSocketServer(
      new EventEmitter() as unknown as Server
    );
    const channel = 'chat:synthetic';
    const client = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      userId: 'synthetic',
      channels: new Set([channel]),
      remoteIp: '127.0.0.1',
      msgTimestamps: [],
      isAlive: true,
      send: vi.fn(),
      terminate: vi.fn(),
      ping: vi.fn(),
    });
    instance.emit('connection', client);
    client.send.mockClear();
    await vi.waitFor(() =>
      expect(sub.subscribe).toHaveBeenCalledWith('ws:broadcast')
    );
    vi.resetModules();
    const route = await import('../lib/ws');
    route.broadcastToChannel(channel, 'conv_status', { historyVersion: 1 });
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(client.send).toHaveBeenCalledTimes(1);
    const data = JSON.stringify({
      channel,
      type: 'conv_status',
      payload: { historyVersion: 2 },
    });
    const incoming = (message: string) =>
      sub.emit('message', 'ws:broadcast', message);
    incoming('invalid');
    incoming(JSON.stringify({ channel, data: 'not JSON' }));
    incoming(
      JSON.stringify({
        channel,
        data: JSON.stringify({ channel: 'chat:other', type: 'text' }),
      })
    );
    sub.emit('message', 'other', JSON.stringify({ channel, data }));
    expect(client.send).toHaveBeenCalledTimes(1);
    incoming(JSON.stringify({ origin: crypto.randomUUID(), channel, data }));
    incoming(JSON.stringify({ channel, data }));
    expect(client.send).toHaveBeenCalledTimes(3);
    expect(client.send).toHaveBeenLastCalledWith(data);
    expect(publish).toHaveBeenCalledTimes(1);
    client.emit('close');
    await route.shutdownWebSocket();
    expect(sub.listeners('message')).toEqual([other]);
  });
  it('detaches on failed subscribe without removing other users of the shared connection', async () => {
    const sub = Object.assign(new EventEmitter(), {
      subscribe: vi.fn().mockRejectedValue(new Error('offline')),
    });
    const other = vi.fn();
    sub.on('message', other);
    relay.getSubscriber.mockReturnValue(sub);
    initWebSocketServer(new EventEmitter() as unknown as Server);
    await vi.waitFor(() => expect(sub.subscribe).toHaveBeenCalledOnce());
    expect(sub.listeners('message')).toEqual([other]);
  });
});

describe('session revocation', () => {
  afterEach(async () => {
    await shutdownWebSocket();
  });
  it('closes only the revoked user sockets when their sessions are invalidated', async () => {
    const server = new EventEmitter() as unknown as Server;
    const instance = initWebSocketServer(server);
    const socket = (userId: string) =>
      Object.assign(new EventEmitter(), {
        readyState: 1,
        bufferedAmount: 0,
        userId,
        channels: new Set<string>(),
        remoteIp: '127.0.0.1',
        msgTimestamps: [] as number[],
        isAlive: true,
        send: vi.fn(),
        close: vi.fn(),
        terminate: vi.fn(),
        ping: vi.fn(),
      });
    const revoked = socket('synthetic-revoked'),
      other = socket('synthetic-other');
    instance.emit('connection', revoked);
    instance.emit('connection', other);
    const { invalidateUserSessions } =
      await import('@/core/lib/auth/session-invalidation');
    await invalidateUserSessions('synthetic-revoked');
    expect(revoked.close).toHaveBeenCalledWith(4001, 'Session revoked');
    expect(other.close).not.toHaveBeenCalled();
  });
});

describe('message scope', () => {
  it('runs module message hooks inside the brand scope the socket was opened from', async () => {
    // ws.ts loads the hook module lazily; load it first so each message below
    // resolves on the cached module instead of racing two first-time imports.
    await import('@/core/lib/module/module-hooks');
    hookState.run.mockClear();
    const seen: [string | null, unknown][] = [];
    hookState.run.mockImplementation(async (..._args: unknown[]) => {
      seen.push([getScope(), _args[3]]);
    });
    const instance = initWebSocketServer(
      new EventEmitter() as unknown as Server
    );
    try {
      for (const siteId of ['alpha', undefined]) {
        const client = Object.assign(new EventEmitter(), {
          readyState: 1,
          bufferedAmount: 0,
          userId: 'synthetic-user',
          siteId,
          connectionId: 'connection-' + (siteId ?? 'single'),
          activeOrgId: 'selected',
          channels: new Set<string>(),
          remoteIp: '127.0.0.1',
          msgTimestamps: [] as number[],
          isAlive: true,
          send: vi.fn(),
          terminate: vi.fn(),
          ping: vi.fn(),
        });
        instance.emit('connection', client);
        const before = seen.length;
        client.emit(
          'message',
          Buffer.from(JSON.stringify({ type: 'voice.offer' })),
          false
        );
        await vi.waitFor(() => expect(seen).toHaveLength(before + 1));
      }
      expect(seen).toEqual([
        ['alpha', 'connection-alpha'],
        [null, 'connection-single'],
      ]);
      expect(hookState.run).toHaveBeenCalledWith(
        'ws.message',
        'synthetic-user',
        { type: 'voice.offer' },
        'connection-alpha',
        'selected'
      );
    } finally {
      hookState.run.mockReset();
      hookState.run.mockResolvedValue(undefined);
      await shutdownWebSocket();
    }
  });
});

describe('authenticated socket cleanup', () => {
  it('ends module work on overflow in the original site scope without dispatching excess frames', async () => {
    const instance = initWebSocketServer(
      new EventEmitter() as unknown as Server
    );
    const client = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      userId: 'owner',
      siteId: 'alpha',
      connectionId: 'busy',
      channels: new Set<string>(),
      remoteIp: '127.0.0.1',
      msgTimestamps: [] as number[],
      isAlive: true,
      send: vi.fn(),
      terminate: vi.fn(),
      ping: vi.fn(),
      close: vi.fn(),
    });
    const scopes: (string | null)[] = [];
    hookState.run.mockClear();
    hookState.run.mockImplementation(async (event: unknown) => {
      if (event === 'ws.closed') scopes.push(getScope());
    });
    try {
      instance.emit('connection', client);
      const send = (type: string) =>
        client.emit('message', Buffer.from(JSON.stringify({ type })), false);
      expect(isSocketConnectionOpen('owner', 'busy')).toBe(true);
      expect(isSocketConnectionOpen('owner', 'other')).toBe(false);
      expect(isSocketConnectionOpen('other', 'busy')).toBe(false);
      send('voice_call_start');
      await vi.waitFor(() => expect(hookState.run).toHaveBeenCalledOnce());
      for (let i = 1; i < 60; i++) send('ping');
      expect(client.close).not.toHaveBeenCalled();
      send('voice_call_end');
      send('voice_call_start');
      expect(client.close).toHaveBeenCalledWith(1013, expect.any(String));
      expect(client.close).toHaveBeenCalledOnce();
      expect(isSocketConnectionOpen('owner', 'busy')).toBe(false);
      await vi.waitFor(() => expect(scopes).toEqual(['alpha']));
      client.emit('close');
      expect(hookState.run).toHaveBeenCalledTimes(2);
      expect(hookState.run).toHaveBeenLastCalledWith(
        'ws.closed',
        'owner',
        'busy'
      );
    } finally {
      hookState.run.mockReset().mockResolvedValue(undefined);
      await shutdownWebSocket();
    }
  });

  it('does not deliver delayed commands after the connection closed during authorization', async () => {
    const instance = initWebSocketServer(
      new EventEmitter() as unknown as Server
    );
    const access = Promise.withResolvers<boolean>();
    const client = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      userId: 'owner',
      connectionId: 'waiting',
      channels: new Set<string>(),
      remoteIp: '127.0.0.1',
      msgTimestamps: [] as number[],
      isAlive: true,
      send: vi.fn(),
      terminate: vi.fn(),
      ping: vi.fn(),
      close: vi.fn(),
      recheck: () => access.promise,
    });
    hookState.run.mockClear();
    try {
      instance.emit('connection', client);
      client.emit(
        'message',
        Buffer.from(JSON.stringify({ type: 'voice_call_start' })),
        false
      );
      client.emit('close');
      access.resolve(true);
      await vi.waitFor(() =>
        expect(hookState.run).toHaveBeenCalledWith(
          'ws.closed',
          'owner',
          'waiting'
        )
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(hookState.run).toHaveBeenCalledOnce();
    } finally {
      await shutdownWebSocket();
    }
  });
  it('runs a connection-scoped close hook once and waits for it on shutdown', async () => {
    hookState.run.mockClear();
    const release = Promise.withResolvers<void>();
    hookState.run.mockReturnValueOnce(release.promise);
    const instance = initWebSocketServer(
      new EventEmitter() as unknown as Server
    );
    const client = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      userId: 'synthetic-user',
      connectionId: 'connection-a',
      channels: new Set<string>(),
      remoteIp: '127.0.0.1',
      msgTimestamps: [] as number[],
      isAlive: true,
      send: vi.fn(),
      terminate: vi.fn(),
      ping: vi.fn(),
    });
    instance.emit('connection', client);
    client.emit('close');
    client.emit('close');
    await new Promise((resolve) => setImmediate(resolve));
    let finished = false;
    const closing = shutdownWebSocket().then(() => {
      finished = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    try {
      expect(finished).toBe(false);
      expect(hookState.run).toHaveBeenCalledOnce();
      expect(hookState.run).toHaveBeenCalledWith(
        'ws.closed',
        'synthetic-user',
        'connection-a'
      );
    } finally {
      release.resolve();
      await closing;
    }
    expect(finished).toBe(true);
  });
});

describe('live socket authorization', () => {
  afterEach(async () => {
    await shutdownWebSocket();
  });
  it.each([false, true])(
    'drops simultaneous messages and broadcasts when access is withdrawn or unavailable (%s)',
    async (failed) => {
      const instance = initWebSocketServer(
        new EventEmitter() as unknown as Server
      );
      const recheck = vi.fn(async () => {
        if (failed) throw new Error('storage');
        return false;
      });
      const client = Object.assign(new EventEmitter(), {
        readyState: 1,
        bufferedAmount: 0,
        userId: 'synthetic-expired',
        channels: new Set(['chat:guarded']),
        connectionId: 'test',
        remoteIp: '127.0.0.1',
        msgTimestamps: [] as number[],
        isAlive: true,
        send: vi.fn(),
        terminate: vi.fn(),
        ping: vi.fn(),
        close: vi.fn(),
        recheck,
        checkedUntil: 0,
      });
      const { broadcastToChannel } = await import('../lib/ws');
      instance.emit('connection', client);
      client.emit(
        'message',
        Buffer.from(JSON.stringify({ type: 'ping' })),
        false
      );
      broadcastToChannel('chat:guarded', 'message', {});
      await vi.waitFor(() =>
        expect(client.close).toHaveBeenCalledWith(
          failed ? 1011 : 1008,
          expect.any(String)
        )
      );
      expect(recheck).toHaveBeenCalledTimes(1);
      expect(client.send).not.toHaveBeenCalled();
      client.emit('close');
    }
  );
});

describe('live organization and staff subscriptions', () => {
  afterEach(async () => {
    access.mockReset();
    await shutdownWebSocket();
  });
  function openClient() {
    const server = initWebSocketServer(new EventEmitter() as unknown as Server);
    const client = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      userId: 'fixture',
      channels: new Set<string>(),
      remoteIp: '127.0.0.1',
      msgTimestamps: [] as number[],
      isAlive: true,
      send: vi.fn(),
      terminate: vi.fn(),
      ping: vi.fn(),
      close: vi.fn(),
    });
    server.emit('connection', client);
    client.send.mockClear();
    return client;
  }
  it('keeps the existing throttle for plain subscription sockets', () => {
    const client = openClient();
    for (let i = 0; i < 62; i++)
      client.emit(
        'message',
        Buffer.from(JSON.stringify({ type: 'ping' })),
        false
      );
    expect(client.send).toHaveBeenCalledTimes(60);
    expect(client.close).not.toHaveBeenCalled();
    client.emit('close');
  });
  it('batches module delivery checks, preserves order and stops after revocation', async () => {
    const { broadcastToChannel } = await import('../lib/ws');
    const { authorizeChannel } = await import('@/core/lib/module/module-hooks');
    const client = openClient(),
      channel = 'module:guard';
    const guard = vi
      .fn()
      .mockResolvedValueOnce(['allow', 'allow'])
      .mockResolvedValueOnce(['deny']);
    vi.mocked(authorizeChannel).mockImplementationOnce(
      async (_user, _name, accept) => {
        accept?.(guard);
        return true;
      }
    );
    client.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'subscribe', channel })),
      false
    );
    await vi.waitFor(() => expect(client.channels.has(channel)).toBe(true));
    client.send.mockClear();
    broadcastToChannel(channel, 'first', {});
    broadcastToChannel(channel, 'second', {});
    await vi.waitFor(() => expect(client.send).toHaveBeenCalledTimes(2));
    expect(guard).toHaveBeenCalledTimes(1);
    expect(client.send.mock.calls[0]?.[0]).toContain('"first"');
    expect(client.send.mock.calls[1]?.[0]).toContain('"second"');
    broadcastToChannel(channel, 'private', {});
    await vi.waitFor(() => expect(client.channels.has(channel)).toBe(false));
    expect(client.send).toHaveBeenCalledTimes(2);
    client.emit('close');
  });
  it.each(['unsubscribe', 'failure', 'backlog'] as const)(
    'drops module frames on %s while delivery is pending',
    async (mode) => {
      const { broadcastToChannel } = await import('../lib/ws');
      const { authorizeChannel } =
        await import('@/core/lib/module/module-hooks');
      const client = openClient(),
        channel = 'module:pending';
      const gate = Promise.withResolvers<readonly ['allow']>();
      const guard = vi.fn(() => gate.promise);
      vi.mocked(authorizeChannel).mockImplementationOnce(
        async (_user, _name, accept) => {
          accept?.(guard);
          return true;
        }
      );
      client.emit(
        'message',
        Buffer.from(JSON.stringify({ type: 'subscribe', channel })),
        false
      );
      await vi.waitFor(() => expect(client.channels.has(channel)).toBe(true));
      client.send.mockClear();
      broadcastToChannel(channel, 'private', {});
      await vi.waitFor(() => expect(guard).toHaveBeenCalledOnce());
      if (mode === 'unsubscribe') {
        client.emit(
          'message',
          Buffer.from(JSON.stringify({ type: 'unsubscribe', channel })),
          false
        );
        await vi.waitFor(() =>
          expect(client.channels.has(channel)).toBe(false)
        );
      }
      if (mode === 'backlog') {
        for (let i = 0; i < 64; i++)
          broadcastToChannel(channel, 'overflow', {});
        expect(client.close).toHaveBeenCalledWith(1013, expect.any(String));
      }
      if (mode === 'failure') gate.reject(new Error('Unavailable'));
      else gate.resolve(['allow']);
      await vi.waitFor(() =>
        expect(client).toMatchObject({ pendingDeliveries: 0, queuedBytes: 0 })
      );
      if (mode === 'failure')
        expect(client.close).toHaveBeenCalledWith(1011, expect.any(String));
      expect(client.channels.has(channel)).toBe(false);
      expect(
        client.send.mock.calls.some(([frame]) =>
          String(frame).includes('private')
        )
      ).toBe(false);
      client.emit('close');
    }
  );
  it.each(['org:fixture', 'admin'])(
    'checks %s again before delivery, including demotion',
    async (channel) => {
      const { broadcastToChannel } = await import('../lib/ws');
      const client = openClient();
      access
        .mockResolvedValueOnce([{ id: 'member', role: 'admin' }])
        .mockResolvedValueOnce([{ id: 'member', role: 'admin' }])
        .mockResolvedValueOnce(channel === 'admin' ? [{ role: 'user' }] : []);
      client.emit(
        'message',
        Buffer.from(JSON.stringify({ type: 'subscribe', channel })),
        false
      );
      await vi.waitFor(() => expect(client.channels.has(channel)).toBe(true));
      client.send.mockClear();
      broadcastToChannel(channel, 'allowed', {});
      broadcastToChannel(channel, 'revoked', {});
      await vi.waitFor(() => expect(client.channels.has(channel)).toBe(false));
      expect(client.send).toHaveBeenCalledTimes(1);
      expect(client.send.mock.calls[0]?.[0]).toContain('"allowed"');
      client.emit('close');
    }
  );
  it('does not rejoin after an unsubscribe races a pending membership check', async () => {
    const client = openClient(),
      channel = 'org:pending';
    let finish: (value: { id: string }[]) => void = () => {};
    access.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    client.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'subscribe', channel })),
      false
    );
    await vi.waitFor(() => expect(access).toHaveBeenCalledOnce());
    client.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'unsubscribe', channel })),
      false
    );
    finish([{ id: 'member' }]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(client.channels.has(channel)).toBe(false);
    expect(client.send).toHaveBeenCalledTimes(1);
    expect(client.send.mock.calls[0]?.[0]).toContain('"unsubscribed"');
    client.emit('close');
  });
  it('preserves delivery order and drops an old subscription even after immediate rejoin', async () => {
    const { broadcastToChannel } = await import('../lib/ws');
    const client = openClient(),
      channel = 'org:pending';
    client.channels.add(channel);
    let finish: (value: { id: string }[]) => void = () => {};
    access
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          })
      )
      .mockResolvedValue([{ id: 'member' }]);
    broadcastToChannel(channel, 'old', {});
    await vi.waitFor(() => expect(access).toHaveBeenCalledOnce());
    for (const type of ['unsubscribe', 'subscribe']) {
      client.emit(
        'message',
        Buffer.from(JSON.stringify({ type, channel })),
        false
      );
    }
    await vi.waitFor(() => expect(client.channels.has(channel)).toBe(true));
    client.send.mockClear();
    broadcastToChannel(channel, 'one', {});
    broadcastToChannel(channel, 'two', {});
    finish([{ id: 'member' }]);
    await vi.waitFor(() => expect(client.send).toHaveBeenCalledTimes(2));
    expect(
      client.send.mock.calls.map((args) => JSON.parse(String(args[0])).type)
    ).toEqual(['one', 'two']);
    client.emit('close');
  });
  it('refuses staff events to an ordinary signed-in customer', async () => {
    const client = openClient();
    access.mockResolvedValueOnce([{ role: 'user' }]);
    client.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'subscribe', channel: 'admin' })),
      false
    );
    await vi.waitFor(() => expect(client.send).toHaveBeenCalledOnce());
    expect(client.channels.has('admin')).toBe(false);
    client.emit('close');
  });
  it('discards queued events after unsubscribe or a failed membership query', async () => {
    const { broadcastToChannel } = await import('../lib/ws');
    const client = openClient();
    const channel = 'org:fixture';
    client.channels.add(channel);
    let resolveCheck: (value: { id: string }[]) => void = () => {};
    access.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve;
        })
    );
    broadcastToChannel(channel, 'pending', {});
    await vi.waitFor(() => expect(access).toHaveBeenCalledOnce());
    client.channels.delete(channel);
    resolveCheck([{ id: 'member' }]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(client.send).not.toHaveBeenCalled();
    client.channels.add(channel);
    access.mockRejectedValueOnce(new Error('unavailable'));
    broadcastToChannel(channel, 'failed', {});
    await vi.waitFor(() => expect(client.channels.has(channel)).toBe(false));
    expect(client.send).not.toHaveBeenCalled();
    client.emit('close');
  });
});
