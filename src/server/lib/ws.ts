import { type PresencePeer, connectPresence } from './ws-presence';
import { and, eq } from 'drizzle-orm';
import type { IncomingMessage, Server } from 'http';
import { WebSocket, WebSocketServer } from 'ws';

import { isImpersonation } from '@/core/lib/auth/guest-history';
import { onSessionsInvalidated } from '@/core/lib/auth/session-invalidation';
import { createLogger } from '@/core/lib/infra/logger';
import { registerMemoryStat } from '@/core/lib/infra/memory-stats';
import { withScopeAsync } from '@/core/lib/infra/scope';
import {
  type ChannelDeliveryGuard,
  authorizeChannel,
} from '@/core/lib/module/module-hooks';
import { resolveSocketSite } from '@/core/lib/site/request';
import { Policy } from '@/core/policy';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member as memberTable } from '@/server/db/schema/organization';

const log = createLogger('ws');

// Cap inbound frame size — the ws default is 100 MiB/frame, so one socket could
// pin huge buffers (a memory-pressure DoS). ws closes the socket (1009) on an
// oversize frame, so this must exceed the largest legitimate message; the
// control protocol here is tiny JSON. Modules streaming binary can raise it.
const MAX_PAYLOAD_BYTES =
  parseInt(process.env.WS_MAX_PAYLOAD_BYTES || '', 10) || 1024 * 1024;
// One user's concurrent socket count is bounded so an abuser can't grow the
// client set without limit; multi-tab/device use stays well under this.
const MAX_CONNECTIONS_PER_USER = 20;
// Anonymous sockets (public content channels) are capped per IP instead.
const MAX_ANON_CONNECTIONS_PER_IP = 20;
// Drop further sends to a socket whose outbound buffer is this backed up (a
// slow or stalled reader) instead of growing the in-process send buffer.
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
// Bound the per-socket subscription set and channel-name length.
const MAX_CHANNELS_PER_SOCKET = 64;
const MAX_CHANNEL_LENGTH = 128;
// Inbound message budget per socket (sliding window). Control traffic is a few
// messages per minute; module message types ride the same budget.
const RATE_LIMIT_MAX = 60;
const RATE_LIMIT_WINDOW_MS = 60_000;

interface DeliveryQueue {
  guard: ChannelDeliveryGuard;
  pending: string[];
  running: boolean;
}
interface AuthenticatedSocket extends WebSocket {
  viewing?: { visible: boolean; until: number };
  deliveries?: Map<string, DeliveryQueue>;
  userId?: string;
  recheck?: () => Promise<boolean>;
  checking?: Promise<boolean>;
  checkedUntil?: number;
  queuedBytes?: number;
  protectedTail?: Promise<void>;
  pendingDeliveries?: number;
  channelTokens?: Map<string, symbol>;
  pendingChannels?: Map<string, symbol>;
  /** Registered site the socket was opened from; undefined in single-site mode. */
  siteId?: string;
  connectionId: string;
  activeOrgId?: string;
  channels: Set<string>;
  isAlive: boolean;
  remoteIp: string;
  msgTimestamps: number[];
  hasModuleTraffic?: boolean;
}

// Next.js route bundles and the custom server must reach the same live sockets.
// This is process-local; independent deployments never share this registry.
const runtime = globalThis as typeof globalThis & {
  __indigoWsRuntime?: {
    presence?: PresencePeer | undefined;
    broadcastOrigin?: string;
    detachBroadcast?: (() => void) | undefined;
    wss: WebSocketServer | null;
    closingHooks: Set<Promise<void>>;
    clients: Set<AuthenticatedSocket>;
    socketsByUser: Map<string, Set<AuthenticatedSocket>>;
    anonByIp: Map<string, number>;
  };
};
const socketState = (runtime.__indigoWsRuntime ??= {
  wss: null,
  closingHooks: new Set<Promise<void>>(),
  clients: new Set<AuthenticatedSocket>(),
  socketsByUser: new Map<string, Set<AuthenticatedSocket>>(),
  anonByIp: new Map<string, number>(),
});
// A route bundle and the custom server can both publish for the same sockets.
const broadcastOrigin = (socketState.broadcastOrigin ??= crypto.randomUUID());
const { clients, socketsByUser, anonByIp } = socketState;
const closingHooks = (socketState.closingHooks ??= new Set<Promise<void>>());
registerMemoryStat('wsClosingHooks', () => closingHooks.size);

registerMemoryStat('wsClients', () => clients.size);
registerMemoryStat('wsUsers', () => socketsByUser.size);
registerMemoryStat('wsAnonIps', () => anonByIp.size);

function parseCookies(header: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  header.split(';').forEach((cookie) => {
    const [name, ...rest] = cookie.trim().split('=');
    if (name) cookies[name] = rest.join('=');
  });
  return cookies;
}

function getClientIp(request: IncomingMessage): string {
  const h = request.headers;
  const forwarded =
    (h['cf-connecting-ip'] as string | undefined) ??
    (h['x-real-ip'] as string | undefined) ??
    (h['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim();
  return forwarded || request.socket.remoteAddress || 'unknown';
}

function rejectUpgrade(
  socket: {
    end: (s: string, cb?: () => void) => void;
    destroy: () => void;
  },
  status: string
): void {
  // end() flushes the status before closing; destroy() alone discards it, so
  // clients would see a dropped connection instead of the reason.
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`, () =>
    socket.destroy()
  );
}

/** Recheck after a module's asynchronous import, before starting connection-owned work. */
export function isSocketConnectionOpen(
  userId: string,
  connectionId: string
): boolean {
  const sockets = socketsByUser.get(userId);
  if (!sockets || !connectionId) return false;
  for (const ws of sockets) {
    if (ws.connectionId === connectionId && ws.readyState === WebSocket.OPEN)
      return true;
  }
  return false;
}

function track(ws: AuthenticatedSocket): void {
  clients.add(ws);
  if (ws.userId) {
    let set = socketsByUser.get(ws.userId);
    if (!set) {
      set = new Set();
      socketsByUser.set(ws.userId, set);
    }
    set.add(ws);
  } else {
    anonByIp.set(ws.remoteIp, (anonByIp.get(ws.remoteIp) ?? 0) + 1);
  }
}

function untrack(ws: AuthenticatedSocket): void {
  if (!clients.delete(ws)) return;
  ws.deliveries?.clear();
  ws.channelTokens?.clear();
  ws.pendingChannels?.clear();
  if (ws.userId) {
    const set = socketsByUser.get(ws.userId);
    if (set) {
      set.delete(ws);
      if (set.size === 0) socketsByUser.delete(ws.userId);
    }
  } else {
    const n = (anonByIp.get(ws.remoteIp) ?? 1) - 1;
    if (n <= 0) anonByIp.delete(ws.remoteIp);
    else anonByIp.set(ws.remoteIp, n);
  }
}

/** Sliding-window budget; returns false when the socket should be throttled. */
function allowMessage(ws: AuthenticatedSocket): boolean {
  const now = Date.now();
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const ts = ws.msgTimestamps;
  while (ts.length > 0 && ts[0] !== undefined && ts[0] <= cutoff) ts.shift();
  if (ts.length >= RATE_LIMIT_MAX) return false;
  ts.push(now);
  return true;
}

export function initWebSocketServer(server: Server): WebSocketServer {
  const instance = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD_BYTES,
    // Off unless WS_PERMESSAGE_DEFLATE=true — ws-library zlib contexts fragment
    // memory under sustained traffic (steady RSS growth; see the ws README).
    // Payloads are small JSON, so compression buys little.
    perMessageDeflate:
      process.env.WS_PERMESSAGE_DEFLATE === 'true'
        ? {
            zlibDeflateOptions: { chunkSize: 1024, memLevel: 7, level: 3 },
            zlibInflateOptions: { chunkSize: 10 * 1024 },
            clientNoContextTakeover: true,
            serverNoContextTakeover: true,
            serverMaxWindowBits: 10,
            concurrencyLimit: 10,
            threshold: 1024,
          }
        : false,
  });
  socketState.detachBroadcast?.();
  socketState.presence?.close();
  socketState.presence = undefined;
  socketState.wss = instance;

  server.on('upgrade', async (request: IncomingMessage, socket, head) => {
    // Only handle /ws path
    const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
    if (url.pathname !== '/ws') return;
    if (socketState.wss !== instance) {
      // Server is shutting down (or was re-initialized) — refuse new sockets.
      socket.destroy();
      return;
    }

    // Node drops the http server's own socket error listener before emitting
    // 'upgrade', and ws only attaches its listener inside handleUpgrade() —
    // so for the whole async auth below the raw socket has none. A client
    // reset mid-await would then be an unhandled 'error' → uncaughtException
    // → server.ts exits. Kept for the socket's life: a debug line per error
    // is cheap, and ws's own handling of the upgraded socket is unaffected.
    socket.on('error', (err: Error) => {
      log.debug('WS upgrade socket error', { error: err.message });
      socket.destroy();
    });

    const siteCheck = resolveSocketSite(
      request.headers.host,
      request.headers.origin
    );
    if (siteCheck.status === 'foreign_origin') {
      rejectUpgrade(socket, '403 Forbidden');
      return;
    }
    if (siteCheck.status === 'unknown') {
      rejectUpgrade(socket, '421 Misdirected Request');
      return;
    }

    try {
      // Anonymous sockets are allowed: public `content:*` channels and module
      // channels (e.g. guest support chat) authorize per subscription instead.
      const login = await authenticateUpgrade(request);
      const userId = login?.userId;
      const remoteIp = getClientIp(request);

      if (userId) {
        if (
          (socketsByUser.get(userId)?.size ?? 0) >= MAX_CONNECTIONS_PER_USER
        ) {
          log.warn('WS connection cap reached for user', { userId });
          rejectUpgrade(socket, '429 Too Many Requests');
          return;
        }
      } else if ((anonByIp.get(remoteIp) ?? 0) >= MAX_ANON_CONNECTIONS_PER_IP) {
        log.warn('WS anonymous connection cap reached for IP', { remoteIp });
        rejectUpgrade(socket, '429 Too Many Requests');
        return;
      }

      instance.handleUpgrade(request, socket, head, (ws) => {
        const client = ws as AuthenticatedSocket;
        client.userId = userId ?? undefined;
        if (login) {
          client.recheck = login.recheck;
          client.activeOrgId = login.activeOrgId;
          client.checkedUntil = Date.now() + 1000;
        }
        client.siteId =
          siteCheck.status === 'resolved' ? siteCheck.site.id : undefined;
        client.connectionId = crypto.randomUUID();
        client.channels = new Set();
        client.isAlive = true;
        client.remoteIp = remoteIp;
        client.msgTimestamps = [];

        instance.emit('connection', client, request);
      });
    } catch (err) {
      log.debug('WS upgrade rejected', { error: String(err) });
      rejectUpgrade(socket, '401 Unauthorized');
    }
  });

  instance.on('connection', (ws: AuthenticatedSocket) => {
    track(ws);

    // Without an 'error' listener a socket-level error (reset, oversize frame)
    // becomes an unhandled 'error' event, which throws and takes the process down.
    ws.on('error', (err) => {
      log.debug('WS socket error', { userId: ws.userId, error: err.message });
    });

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    let closed = false;
    const release = () => {
      if (closed) return;
      closed = true;
      untrack(ws);
      if (ws.userId && ws.connectionId) {
        const userId = ws.userId;
        const cleanup = withScopeAsync(ws.siteId ?? null, async () => {
          const { runHook } = await import('@/core/lib/module/module-hooks');
          await runHook('ws.closed', userId, ws.connectionId);
        }).catch((error) => {
          log.warn('WS close hook failed', {
            errorType: error instanceof Error ? error.name : 'unknown',
          });
        });
        closingHooks.add(cleanup);
        void cleanup.finally(() => closingHooks.delete(cleanup));
      }
    };
    ws.on('close', release);

    ws.on('message', (data, isBinary) => {
      if (closed || isBinary) return; // control protocol is JSON text only
      if (!allowMessage(ws)) {
        log.debug('WS message dropped: rate limit', {
          userId: ws.userId,
          ip: ws.remoteIp,
        });
        // A dropped stop command could leave metered work running. Keep
        // the same limit and end only this transport's module work.
        if (ws.hasModuleTraffic) {
          release();
          ws.close(1013, 'Message limit reached');
        }
        return;
      }
      let msg: unknown;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return; // Ignore malformed messages
      }
      if (
        !msg ||
        typeof msg !== 'object' ||
        typeof (msg as { type?: unknown }).type !== 'string'
      )
        return;
      const message = msg as { type: string; channel?: unknown };
      // Count pending commands too, before awaiting session authorization.
      if (
        ws.userId &&
        !['ping', 'viewing', 'subscribe', 'unsubscribe'].includes(message.type)
      )
        ws.hasModuleTraffic = true;
      void withScopeAsync(ws.siteId ?? null, () => handleMessage(ws, message));
    });

    // Send welcome
    trySend(
      ws,
      JSON.stringify({ type: 'connected', payload: { userId: ws.userId } })
    );
  });

  // Heartbeat every 30s
  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.isAlive) {
        client.terminate();
        untrack(client);
        continue;
      }
      if (client.recheck) void authorized(client);
      client.isAlive = false;
      client.ping();
    }
  }, 30_000);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  // Sockets authenticated before a ban or erasure must not outlive it.
  const stopInvalidation = onSessionsInvalidated((userId) => {
    for (const socket of socketsByUser.get(userId) ?? [])
      socket.close(4001, 'Session revoked');
  });

  instance.on('close', () => {
    if (socketState.wss === instance) socketState.detachBroadcast?.();
    clearInterval(heartbeat);
    stopInvalidation();
  });

  // Setup Redis pub/sub if available
  void setupRedisPubSub(instance);
  if (process.env.WS_PRESENCE_NODES && process.env.REDIS_URL) {
    void connectPresence(localChannelPresence, localViewerPresence)
      .then((peer) => {
        if (socketState.wss === instance) socketState.presence = peer;
        else peer?.close();
      })
      .catch(() => log.warn('Socket presence unavailable'));
  }

  return instance;
}

async function authenticateUpgrade(request: IncomingMessage) {
  // Parse session cookie
  const cookieHeader = request.headers.cookie;
  if (!cookieHeader) return null;

  try {
    // Validate the session from the cookie, honouring ban/erasure invalidation
    const { getActiveSession } = await import('./active-session');
    const cookies = parseCookies(cookieHeader);
    const sessionToken =
      cookies['better-auth.session_token'] ??
      cookies['__Secure-better-auth.session_token'];

    if (!sessionToken) return null;

    // Create a fake Request with the cookie header for Better Auth
    const fakeHeaders = new Headers();
    // Retain only session and device cookies, never unrelated site or analytics cookies.
    fakeHeaders.set(
      'cookie',
      cookieHeader
        .split(';')
        .filter((part) =>
          /^(?:__Secure-)?better-auth\.session_token=|^(?:__Host-)?indigo-mfa=/.test(
            part.trim()
          )
        )
        .join('; ')
    );
    if (request.headers.host) fakeHeaders.set('host', request.headers.host);
    const session = await getActiveSession(fakeHeaders);

    if (!session?.user.id || !session.session?.id) return null;
    if (isImpersonation(session.session)) return null;
    const activeOrgId = session.session.activeOrganizationId ?? undefined;
    const userId = session.user.id,
      sessionId = session.session.id;
    return {
      userId,
      activeOrgId,
      recheck: async () => {
        const active = await getActiveSession(fakeHeaders);
        return (
          active?.user.id === userId &&
          active.session.id === sessionId &&
          !isImpersonation(active.session) &&
          (active.session.activeOrganizationId ?? undefined) === activeOrgId
        );
      },
    };
  } catch {
    throw new Error('Socket authentication unavailable');
  }
}

// A single in-flight check covers simultaneous inbound and outbound traffic.
function authorized(ws: AuthenticatedSocket): Promise<boolean> {
  if (!ws.recheck || (ws.checkedUntil ?? 0) > Date.now())
    return Promise.resolve(true);
  if (ws.checking) return ws.checking;
  const until = Date.now() + 1000;
  ws.checking = ws
    .recheck()
    .then((valid) => {
      if (!valid) {
        ws.close(1008, 'Session expired');
        return false;
      }
      ws.checkedUntil = until;
      return ws.readyState === WebSocket.OPEN;
    })
    .catch(() => {
      ws.close(1011, 'Session unavailable');
      return false;
    })
    .finally(() => {
      ws.checking = undefined;
    });
  return ws.checking;
}

async function handleMessage(
  ws: AuthenticatedSocket,
  msg: { type: string; channel?: unknown }
) {
  if (ws.recheck && !(await authorized(ws))) return;
  if (!clients.has(ws) || ws.readyState !== WebSocket.OPEN) return;
  const channel = typeof msg.channel === 'string' ? msg.channel : undefined;

  switch (msg.type) {
    case 'viewing': {
      if (
        ws.userId &&
        clients.has(ws) &&
        ws.readyState === WebSocket.OPEN &&
        'visible' in msg &&
        typeof msg.visible === 'boolean' &&
        Object.keys(msg).length === 2
      ) {
        ws.viewing = { visible: msg.visible, until: Date.now() + 150000 };
      }
      return;
    }
    case 'subscribe': {
      if (!channel || channel.length > MAX_CHANNEL_LENGTH) return;
      const pending = (ws.pendingChannels ??= new Map<string, symbol>());
      if (ws.channels.size + pending.size >= MAX_CHANNELS_PER_SOCKET) {
        trySend(
          ws,
          JSON.stringify({
            type: 'error',
            payload: { message: 'Too many subscriptions' },
          })
        );
        return;
      }
      const request = Symbol();
      pending.set(channel, request);
      try {
        let guard: ChannelDeliveryGuard | undefined;
        const eligible = await canSubscribe(ws, channel, (check) => {
          guard = check;
        });
        if (ws.recheck && !(await authorized(ws))) return;
        if (
          !clients.has(ws) ||
          ws.readyState !== WebSocket.OPEN ||
          pending.get(channel) !== request
        )
          return;
        if (!eligible) {
          ws.channels.delete(channel);
          ws.deliveries?.delete(channel);
          ws.channelTokens?.delete(channel);
          trySend(
            ws,
            JSON.stringify({
              type: 'error',
              payload: { message: 'Cannot subscribe to channel' },
            })
          );
          return;
        }
        if (guard) {
          const deliveries = (ws.deliveries ??= new Map<
            string,
            DeliveryQueue
          >());
          if (!deliveries.has(channel))
            deliveries.set(channel, { guard, pending: [], running: false });
        }
        ws.channels.add(channel);
        trySend(ws, JSON.stringify({ type: 'subscribed', channel }));
      } finally {
        if (pending.get(channel) === request) pending.delete(channel);
      }
      break;
    }
    case 'unsubscribe': {
      if (!channel) return;
      ws.pendingChannels?.delete(channel);
      ws.channels.delete(channel);
      ws.deliveries?.delete(channel);
      ws.channelTokens?.delete(channel);
      trySend(ws, JSON.stringify({ type: 'unsubscribed', channel }));
      break;
    }
    case 'ping': {
      trySend(ws, JSON.stringify({ type: 'pong' }));
      break;
    }
    default: {
      // Delegate unhandled message types to module hooks (e.g., voice calls);
      // they run in the brand scope the message listener established.
      if (ws.userId) {
        const userId = ws.userId;
        import('@/core/lib/module/module-hooks')
          .then(({ runHook }) => {
            if (!clients.has(ws) || ws.readyState !== WebSocket.OPEN) return;
            runHook(
              'ws.message',
              userId,
              msg,
              ws.connectionId,
              ws.activeOrgId
            ).catch(() => {});
          })
          .catch(() => {});
      }
      break;
    }
  }
}

async function canSubscribe(
  ws: AuthenticatedSocket,
  channel: string,
  onGuard?: (guard: ChannelDeliveryGuard) => void
): Promise<boolean> {
  // user:<id> — only own channel
  if (channel.startsWith('user:')) {
    return !!ws.userId && channel === `user:${ws.userId}`;
  }
  // org:<orgId> — must be authenticated + org member
  if (channel.startsWith('org:')) {
    if (!ws.userId) return false;
    const orgId = channel.slice(4);
    if (ws.activeOrgId !== undefined && ws.activeOrgId !== orgId) return false;
    try {
      const [membership] = await db
        .select({ id: memberTable.id })
        .from(memberTable)
        .where(
          and(
            eq(memberTable.organizationId, orgId),
            eq(memberTable.userId, ws.userId)
          )
        )
        .limit(1);
      return !!membership;
    } catch {
      return false;
    }
  }
  if (channel === 'admin') {
    if (!ws.userId) return false;
    try {
      const [current] = await db
        .select({ role: user.role })
        .from(user)
        .where(and(eq(user.id, ws.userId), eq(user.banned, false)))
        .limit(1);
      return Policy.for(current?.role).canAccessAdmin();
    } catch {
      return false;
    }
  }
  // content:<id> — public
  if (channel.startsWith('content:')) {
    return true;
  }

  // Delegate to module-registered channel authorizers
  return authorizeChannel(ws.userId, channel, onGuard, ws.activeOrgId);
}

// Send a pre-serialized string to one socket, dropping it under backpressure
// (a slow/stalled reader) so the in-process send buffer can't grow unbounded.
function trySend(ws: AuthenticatedSocket, message: string): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.recheck && (ws.checkedUntil ?? 0) <= Date.now()) {
    const bytes = Buffer.byteLength(message);
    if ((ws.queuedBytes ?? 0) + bytes + ws.bufferedAmount > MAX_BUFFERED_BYTES)
      return;
    ws.queuedBytes = (ws.queuedBytes ?? 0) + bytes;
    void authorized(ws).then((ok) => {
      ws.queuedBytes = (ws.queuedBytes ?? 0) - bytes;
      if (
        ok &&
        ws.readyState === WebSocket.OPEN &&
        ws.bufferedAmount <= MAX_BUFFERED_BYTES
      )
        ws.send(message);
    });
    return;
  }
  if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
    log.warn('Dropping WS send: socket backpressured', {
      userId: ws.userId,
      bufferedAmount: ws.bufferedAmount,
    });
    return;
  }
  ws.send(message);
}

// Global session validity does not prove that the socket still belongs to
// this organization or to staff. Bound pending work and preserve event order.
function sendProtected(
  ws: AuthenticatedSocket,
  channel: string,
  message: string
) {
  const bytes = Buffer.byteLength(message);
  if (
    ws.readyState !== WebSocket.OPEN ||
    (ws.pendingDeliveries ?? 0) >= 64 ||
    (ws.queuedBytes ?? 0) + bytes + ws.bufferedAmount > MAX_BUFFERED_BYTES
  )
    return;
  const tokens = (ws.channelTokens ??= new Map<string, symbol>());
  const token = tokens.get(channel) ?? Symbol();
  tokens.set(channel, token);
  const current = () =>
    clients.has(ws) &&
    ws.readyState === WebSocket.OPEN &&
    ws.channels.has(channel) &&
    tokens.get(channel) === token;
  ws.queuedBytes = (ws.queuedBytes ?? 0) + bytes;
  ws.pendingDeliveries = (ws.pendingDeliveries ?? 0) + 1;
  const task = (ws.protectedTail ?? Promise.resolve())
    .then(async () => {
      if (!current() || !(await authorized(ws)) || !current()) return;
      if (!(await canSubscribe(ws, channel))) {
        if (current()) {
          ws.channels.delete(channel);
          tokens.delete(channel);
        }
        return;
      }
      if (!current() || !(await authorized(ws)) || !current()) return;
      if (ws.bufferedAmount + bytes <= MAX_BUFFERED_BYTES) ws.send(message);
    })
    .catch(() => {
      if (current()) ws.close(1011, 'Channel unavailable');
    })
    .finally(() => {
      ws.queuedBytes = (ws.queuedBytes ?? 0) - bytes;
      ws.pendingDeliveries = (ws.pendingDeliveries ?? 0) - 1;
      if (ws.protectedTail === task) ws.protectedTail = undefined;
    });
  ws.protectedTail = task;
}
// A subscription retains its own module's guard across route bundles. Coalesce
// bursts of streaming frames without caching permission across batches.
function enqueueDelivery(
  ws: AuthenticatedSocket,
  channel: string,
  queue: DeliveryQueue,
  message: string
) {
  const bytes = Buffer.byteLength(message);
  if (ws.readyState !== WebSocket.OPEN) return;
  if (
    (ws.pendingDeliveries ?? 0) >= 64 ||
    (ws.queuedBytes ?? 0) + bytes + ws.bufferedAmount > MAX_BUFFERED_BYTES
  ) {
    ws.deliveries?.delete(channel);
    ws.channels.delete(channel);
    ws.close(1013, 'Delivery backlog');
    return;
  }
  ws.pendingDeliveries = (ws.pendingDeliveries ?? 0) + 1;
  ws.queuedBytes = (ws.queuedBytes ?? 0) + bytes;
  queue.pending.push(message);
  if (queue.running) return;
  queue.running = true;
  void flushDeliveries(ws, channel, queue);
}
async function flushDeliveries(
  ws: AuthenticatedSocket,
  channel: string,
  queue: DeliveryQueue
) {
  const current = () =>
    clients.has(ws) &&
    ws.readyState === WebSocket.OPEN &&
    ws.channels.has(channel) &&
    ws.deliveries?.get(channel) === queue;
  const release = (frames: string[]) => {
    ws.pendingDeliveries = (ws.pendingDeliveries ?? 0) - frames.length;
    for (const frame of frames)
      ws.queuedBytes = (ws.queuedBytes ?? 0) - Buffer.byteLength(frame);
  };
  try {
    while (current() && queue.pending.length) {
      // Share one fresh query across events already waiting when the batch starts.
      await new Promise<void>((resolve) => setTimeout(resolve, 16));
      if (!current() || !(await authorized(ws)) || !current()) return;
      const frames = queue.pending.splice(0);
      try {
        const decisions = await queue.guard(
          ws.userId,
          channel,
          frames,
          ws.activeOrgId
        );
        if (!current() || !(await authorized(ws)) || !current()) return;
        if (decisions.length !== frames.length)
          throw Error('Missing delivery decision');
        let denied = false;
        for (const [index, frame] of frames.entries()) {
          const decision = decisions[index];
          if (decision === 'allow' || decision === 'close') {
            if (!current()) return;
            if (
              ws.bufferedAmount + Buffer.byteLength(frame) >
              MAX_BUFFERED_BYTES
            )
              throw Error('Backpressure');
            ws.send(frame);
          }
          if (decision !== 'allow') denied = true;
          if (decision === 'close') break;
        }
        if (denied && current()) {
          ws.channels.delete(channel);
          ws.deliveries?.delete(channel);
          return;
        }
      } finally {
        release(frames);
      }
    }
  } catch {
    if (current()) {
      ws.channels.delete(channel);
      ws.deliveries?.delete(channel);
      ws.close(1011, 'Channel unavailable');
    }
  } finally {
    release(queue.pending.splice(0));
    queue.running = false;
  }
}
function broadcastLocal(channel: string, message: string): void {
  for (const client of clients) {
    if (!client.channels.has(channel)) continue;
    const queue = client.deliveries?.get(channel);
    if (queue) enqueueDelivery(client, channel, queue, message);
    else if (channel === 'admin' || channel.startsWith('org:'))
      sendProtected(client, channel, message);
    else trySend(client, message);
  }
}

/** Broadcast to all clients subscribed to a channel */
export function broadcastToChannel(
  channel: string,
  type: string,
  payload: unknown
): void {
  const message = JSON.stringify({ type, channel, payload });

  // Local broadcast
  broadcastLocal(channel, message);

  // Redis publish for multi-instance
  publishToRedis(channel, message);
}

/** Send to a specific user across all their connections */
export function sendToUser(
  userId: string,
  type: string,
  payload: unknown
): void {
  broadcastToChannel(`user:${userId}`, type, payload);
}

/** Send to all members of an org */
export function sendToOrg(orgId: string, type: string, payload: unknown): void {
  broadcastToChannel(`org:${orgId}`, type, payload);
}

// Redis pub/sub for multi-instance support
const broadcastTopic = 'ws:broadcast';
async function setupRedisPubSub(instance: WebSocketServer): Promise<void> {
  try {
    const { getSubscriber } = await import('@/core/lib/infra/redis');
    if (socketState.wss !== instance) return;
    const subscriber = getSubscriber();
    if (!subscriber) return;

    const onMessage = (topic: string, message: string) => {
      if (topic !== broadcastTopic || socketState.wss !== instance) return;
      try {
        const { origin, channel, data } = JSON.parse(message);
        // Local subscribers already received the event synchronously. An older
        // publisher may omit origin during a rolling update.
        if (
          origin === broadcastOrigin ||
          typeof channel !== 'string' ||
          typeof data !== 'string'
        )
          return;
        const frame = JSON.parse(data);
        if (frame?.channel !== channel || typeof frame.type !== 'string')
          return;
        broadcastLocal(channel, data);
      } catch {
        // Ignore malformed frames from the shared subscriber.
      }
    };
    const detach = () => {
      subscriber.off('message', onMessage);
      if (socketState.detachBroadcast === detach)
        socketState.detachBroadcast = undefined;
    };
    socketState.detachBroadcast = detach;
    subscriber.on('message', onMessage);
    try {
      await subscriber.subscribe(broadcastTopic);
    } catch {
      detach();
      throw new Error('Socket subscription failed');
    }
  } catch {
    if (socketState.wss === instance)
      log.warn('Remote socket events unavailable');
  }
}

async function publishToRedis(channel: string, data: string): Promise<void> {
  try {
    const { getPublisher } = await import('@/core/lib/infra/redis');
    const publisher = getPublisher();
    if (!publisher) return;
    await publisher.publish(
      broadcastTopic,
      JSON.stringify({ origin: broadcastOrigin, channel, data })
    );
  } catch {
    // An unavailable relay must not roll back an already delivered local event.
  }
}

/** Presence is process-local. Do not infer absence on another node. */
export function localChannelPresence(
  userId: string,
  channel: string
): boolean | null {
  if (!socketState.wss) return null;
  for (const socket of socketsByUser.get(userId) ?? []) {
    if (socket.readyState === WebSocket.OPEN && socket.channels.has(channel))
      return true;
  }
  return false;
}

/** Unknown or stale reports cannot establish absence, even on a subscribed tab. */
export function localViewerPresence(userId: string): boolean | null {
  if (!socketState.wss) return null;
  let unknown = false;
  const now = Date.now();
  for (const socket of socketsByUser.get(userId) ?? []) {
    if (socket.readyState !== WebSocket.OPEN) continue;
    if (!socket.viewing || socket.viewing.until <= now) unknown = true;
    else if (socket.viewing.visible) return true;
  }
  return unknown ? null : false;
}

export async function confirmedViewerAbsence(userId: string) {
  const peer = socketState.presence;
  return (
    !!peer &&
    localViewerPresence(userId) === false &&
    (await peer.absent(userId, null)) &&
    socketState.presence === peer &&
    localViewerPresence(userId) === false
  );
}

export async function confirmedChannelAbsence(userId: string, channel: string) {
  const peer = socketState.presence;
  return (
    !!peer &&
    localChannelPresence(userId, channel) === false &&
    (await peer.absent(userId, channel)) &&
    socketState.presence === peer &&
    localChannelPresence(userId, channel) === false
  );
}

export function getWss(): WebSocketServer | null {
  return socketState.wss;
}

export async function shutdownWebSocket(): Promise<void> {
  const instance = socketState.wss;
  socketState.wss = null;
  socketState.detachBroadcast?.();
  socketState.presence?.close();
  socketState.presence = undefined;
  if (instance) {
    for (const client of clients) client.terminate();
    await new Promise<void>((resolve) => instance.close(() => resolve()));
    clients.clear();
    socketsByUser.clear();
    anonByIp.clear();
  }
  await Promise.allSettled([...closingHooks]);
}
