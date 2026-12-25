// @vitest-environment node
import { DELETE, GET, POST } from '../route';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const authenticate = vi.hoisted(() => vi.fn());
const limit = vi.hoisted(() =>
  vi.fn(async (_key: string, _window: number, _max: number) => true)
);
const scoped = vi.hoisted(() => vi.fn());

vi.mock('@/config/mcp-tools', () => ({
  projectMcpTools: { hidden: () => false, promoted: {} },
}));
vi.mock('@/core/lib/api/edge-rate-limit', () => ({ edgeRateLimit: limit }));
vi.mock('@/core/lib/api/client-ip', () => ({ getClientIp: () => '192.0.2.1' }));
vi.mock('@/core/lib/site/route-scope', () => ({
  withSiteScope: (request: Request, run: () => unknown) => {
    scoped(request);
    return run();
  },
}));
vi.mock('@/core/lib/mcp/auth', () => ({
  authenticateMcpRequest: authenticate,
  buildAnonymousContext: () => ({ user: null }),
  buildWwwAuthenticate: () => 'Bearer resource_metadata="x"',
}));
vi.mock('@/core/lib/mcp/server', async () => {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { ListToolsRequestSchema } =
    await import('@modelcontextprotocol/sdk/types.js');
  return {
    buildAuthInfoForInvocation: () => ({ token: '', clientId: '', scopes: [] }),
    createMcpServer: async () => {
      const server = new Server(
        { name: 'test', version: '1' },
        { capabilities: { tools: {} } }
      );
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [],
      }));
      return server;
    },
  };
});

const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const request = (
  body: BodyInit | null = JSON.stringify(list),
  headers: Record<string, string> = {},
  method = 'POST'
) =>
  new Request('http://localhost/api/mcp', {
    method,
    body: method === 'POST' ? body : undefined,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    duplex: 'half',
  } as RequestInit);

beforeEach(() => {
  limit.mockReset().mockResolvedValue(true);
  scoped.mockReset();
  authenticate
    .mockReset()
    .mockResolvedValue({ ok: true, context: { user: { id: 'user-1' } } });
});
afterEach(() => vi.unstubAllEnvs());

it('answers a signed-in client inside the brand of the request', async () => {
  const response = await POST(
    request(undefined, { authorization: 'Bearer x' })
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ result: { tools: [] } });
  expect(scoped).toHaveBeenCalledOnce();
  expect(limit.mock.calls.map(([key]) => key)).toEqual([
    'mcp:192.0.2.1',
    'mcp-user:user-1',
  ]);
});

it('challenges a production request without a credential, also for GET', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  authenticate.mockResolvedValue({
    ok: false,
    status: 401,
    message: 'Missing',
  });
  for (const response of [
    await POST(request()),
    await GET(request(null, {}, 'GET')),
  ]) {
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('Bearer');
    // Without this a web client cannot read the challenge.
    expect(response.headers.get('access-control-expose-headers')).toContain(
      'www-authenticate'
    );
  }
});

it('sends no challenge when the account may not use agents', async () => {
  authenticate.mockResolvedValue({ ok: false, status: 403, message: 'No' });
  const response = await POST(
    request(undefined, { authorization: 'Bearer x' })
  );
  expect(response.status).toBe(403);
  expect(response.headers.get('www-authenticate')).toBeNull();
});

it('limits an address before the credential is read, and an account after it', async () => {
  limit.mockResolvedValueOnce(false);
  const first = await POST(request(undefined, { authorization: 'Bearer x' }));
  expect(first.status).toBe(429);
  expect(first.headers.get('retry-after')).toBe('60');
  expect(authenticate).not.toHaveBeenCalled();
  limit.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const second = await POST(request(undefined, { authorization: 'Bearer x' }));
  expect(second.status).toBe(429);
});

it('refuses other methods, broken JSON, long batches and large bodies', async () => {
  const headers = { authorization: 'Bearer x' };
  expect((await GET(request(null, headers, 'GET'))).status).toBe(405);
  expect((await DELETE(request(null, headers, 'DELETE'))).status).toBe(405);
  expect((await POST(request('{', headers))).status).toBe(400);
  const batch = JSON.stringify(Array.from({ length: 21 }, () => list));
  expect((await POST(request(batch, headers))).status).toBe(400);
  // A chunked body announces no length, so the bytes themselves must be counted.
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent++;
      controller.enqueue(new Uint8Array(1024 * 1024));
      if (sent > 30) controller.close();
    },
  });
  expect((await POST(request(stream, headers))).status).toBe(413);
  expect(sent).toBeLessThan(20);
});
