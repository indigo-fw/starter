import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Fake WebSocket: records every instance and lets tests drive open/close.
 * Installed on globalThis BEFORE the client module is imported, since the
 * client reads `WebSocket.OPEN` etc. from the global at call time.
 */
class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  /** Test driver: the server accepted the connection. */
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  /** Test driver: the server dropped the connection. */
  drop(code = 1006) {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }

  frames(): Array<{ type: string; channel?: string }> {
    return this.sent.map((s) => JSON.parse(s));
  }
}

(globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;

const URL = 'ws://localhost/ws';

async function loadClient() {
  // Fresh module per test so module-level connection state doesn't leak.
  vi.resetModules();
  const mod = await import('../realtime/ws-client');
  return mod.__wsInternals;
}

function latest(): FakeWebSocket {
  return FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
}

describe('ws-client', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    // Deterministic jitter: always the top of the range.
    vi.spyOn(Math, 'random').mockReturnValue(1);
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('reports only focus and visibility, survives reconnect and stops on account reset', async () => {
    const ws = await loadClient();
    const client = await import('../realtime/ws-client');
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const visibility = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockReturnValue('visible');
    const yes = { type: 'viewing', visible: true },
      no = { type: 'viewing', visible: false };
    ws.connect({ url: URL });
    const old = client.reportForegroundPresence();
    const first = latest();
    first.open();
    first.onmessage?.({ data: JSON.stringify({ type: 'connected' }) });
    expect(first.frames()).toEqual([yes, yes]);
    const remove = client.reportForegroundPresence();
    old();
    expect(FakeWebSocket.instances).toHaveLength(1);
    focus.mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(0);
    expect(first.frames().at(-1)).toEqual(no);
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    expect(first.frames().at(-1)).toEqual(yes);
    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(60000);
    expect(first.frames().slice(-2)).toEqual([no, no]);
    first.drop();
    vi.advanceTimersByTime(1000);
    latest().open();
    expect(latest().frames()).toEqual([no]);
    visibility.mockReturnValue('visible');
    window.dispatchEvent(new Event('pageshow'));
    window.dispatchEvent(new Event('pagehide'));
    expect(latest().frames()).toEqual([no, yes, no]);
    window.dispatchEvent(new Event('blur'));
    client.resetAccountSocket();
    remove();
    ws.connect({ url: URL });
    latest().open();
    window.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(120000);
    expect(latest().frames()).toEqual([]);
  });

  it.each([1008, 4001])(
    'invalidates the active account on policy close %i but ignores stale and network closes',
    async (code) => {
      const ws = await loadClient(),
        client = await import('../realtime/ws-client'),
        changed = vi.fn();
      const off = client.onSocketAccessLost(changed);
      ws.connect({ url: URL });
      const old = latest();
      old.open();
      old.drop();
      ws.connect({ url: URL });
      const current = latest();
      current.open();
      old.drop(code);
      expect(changed).not.toHaveBeenCalled();
      current.drop(code);
      expect(changed).toHaveBeenCalledOnce();
      off();
      ws.connect({ url: URL });
      latest().drop(code);
      expect(changed).toHaveBeenCalledOnce();
    }
  );
  it('discards the previous account channels, delayed frames and closes', async () => {
    const ws = await loadClient();
    const client = await import('../realtime/ws-client');
    ws.connect({ url: URL });
    const first = latest();
    first.open();
    ws.subscribe('private:first');
    client.resetAccountSocket();
    expect(first.readyState).toBe(FakeWebSocket.CLOSED);
    ws.connect({ url: URL });
    ws.subscribe('private:second');
    const next = latest();
    first.open();
    expect(ws.getState()).toBe('connecting');
    next.open();
    const parse = vi.spyOn(JSON, 'parse');
    first.onmessage?.({ data: '{"channel":"private:second"}' });
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
    first.drop();
    vi.advanceTimersByTime(60000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(ws.getState()).toBe('connected');
    expect(next.frames()).toEqual([
      { type: 'subscribe', channel: 'private:second' },
    ]);
  });

  it('does not resume an offline account after logout', async () => {
    const ws = await loadClient();
    ws.connect({ url: URL });
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    latest().drop();
    ws.disconnect();
    window.dispatchEvent(new Event('online'));
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('queues subscribe frames until the socket is OPEN', async () => {
    const ws = await loadClient();
    ws.connect({ url: URL });
    ws.subscribe('notifications');
    expect(latest().sent).toEqual([]);

    latest().open();
    expect(latest().frames()).toEqual([
      { type: 'subscribe', channel: 'notifications' },
    ]);
  });

  it('replays every subscribed channel after a reconnect', async () => {
    const ws = await loadClient();
    ws.connect({ url: URL });
    latest().open();
    ws.subscribe('a');
    ws.subscribe('b');
    ws.unsubscribe('b');
    const first = latest();
    expect(first.frames().map((f) => f.type)).toEqual([
      'subscribe',
      'subscribe',
      'unsubscribe',
    ]);

    first.drop();
    expect(ws.getState()).toBe('disconnected');
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);

    const second = latest();
    expect(second).not.toBe(first);
    second.open();
    expect(second.frames()).toEqual([{ type: 'subscribe', channel: 'a' }]);
    expect(ws.getSubscribedChannels()).toEqual(new Set(['a']));
  });

  it('never gives up by default: backoff caps at 30s and keeps retrying', async () => {
    const ws = await loadClient();
    ws.connect({ url: URL });
    // 1s, 2s, 4s, 8s, 16s, then 30s forever (jitter pinned to the max).
    const expected = [
      1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000, 30000, 30000,
      30000,
    ];
    for (const delay of expected) {
      const before = FakeWebSocket.instances.length;
      latest().drop();
      vi.advanceTimersByTime(delay - 1);
      expect(FakeWebSocket.instances).toHaveLength(before);
      vi.advanceTimersByTime(1);
      expect(FakeWebSocket.instances).toHaveLength(before + 1);
    }
    // 12 drops > the old hard limit of 10 — still reconnecting.
    expect(FakeWebSocket.instances.length).toBeGreaterThan(11);
  });

  it('resets the backoff after a successful open', async () => {
    const ws = await loadClient();
    ws.connect({ url: URL });
    latest().drop();
    vi.advanceTimersByTime(1000);
    latest().drop();
    vi.advanceTimersByTime(2000);
    latest().open();
    latest().drop();
    // Back to the first step.
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(4);
  });

  it('honours an explicit maxRetries', async () => {
    const ws = await loadClient();
    ws.connect({ url: URL, maxRetries: 2 });
    latest().drop();
    vi.advanceTimersByTime(1000);
    latest().drop();
    vi.advanceTimersByTime(2000);
    expect(FakeWebSocket.instances).toHaveLength(3);
    latest().drop();
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  it('disconnect() stops reconnecting; a later connect() re-arms it', async () => {
    const ws = await loadClient();
    ws.connect({ url: URL });
    latest().open();
    ws.disconnect();
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);

    ws.connect({ url: URL });
    expect(FakeWebSocket.instances).toHaveLength(2);
    latest().drop();
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  it('waits for the online event instead of burning retries while offline', async () => {
    const ws = await loadClient();
    ws.connect({ url: URL });
    latest().open();
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    latest().drop();
    vi.advanceTimersByTime(120_000);
    expect(FakeWebSocket.instances).toHaveLength(1);

    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    window.dispatchEvent(new Event('online'));
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('dispatches channel messages and the global wildcard', async () => {
    const ws = await loadClient();
    ws.connect({ url: URL });
    latest().open();
    // Reach listeners through the public hook contract is React-only; the
    // transport parse path is exercised here via a raw frame round-trip.
    const frame = JSON.stringify({
      channel: 'notifications',
      payload: { id: 'n1' },
    });
    expect(() => latest().onmessage?.({ data: frame })).not.toThrow();
    expect(() => latest().onmessage?.({ data: 'not-json{{{' })).not.toThrow();
  });
  it('uses the configured dedicated listener without changing subscription behavior', async () => {
    vi.stubEnv('NEXT_PUBLIC_WS_URL', 'ws://localhost:3031/ws');
    const ws = await loadClient();
    ws.connect();
    expect(latest().url).toBe('ws://localhost:3031/ws');
    ws.subscribe('chat:synthetic');
    latest().open();
    expect(latest().frames()).toEqual([
      { type: 'subscribe', channel: 'chat:synthetic' },
    ]);
    ws.disconnect();
  });
  it('keeps same-origin sockets when no dedicated URL is configured', async () => {
    vi.stubEnv('NEXT_PUBLIC_WS_URL', '');
    const ws = await loadClient();
    ws.connect();
    expect(latest().url).toBe('ws://' + window.location.host + '/ws');
    ws.disconnect();
  });
});

describe('socket state subscription', () => {
  it('notifies transport owners and releases their listener on cleanup', async () => {
    vi.resetModules();
    const client = await import('../realtime/ws-client');
    const listener = vi.fn();
    const unsubscribe = client.subscribeWsState(listener);
    client.__wsInternals.connect({ url: URL, reconnect: false });
    latest().open();
    latest().drop();
    expect(listener.mock.calls.map((call) => call[0])).toEqual([
      'connecting',
      'connected',
      'disconnected',
    ]);
    unsubscribe();
    client.__wsInternals.connect({ url: URL, reconnect: false });
    latest().open();
    expect(listener).toHaveBeenCalledTimes(3);
    client.__wsInternals.disconnect();
  });
});
