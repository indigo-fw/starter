/**
 * Indigo MCP (Model Context Protocol) endpoint.
 *
 *   Provision an API key with the `mcp:invoke` scope, then connect with:
 *     Authorization: Bearer <key>
 *     Content-Type:  application/json
 *
 * Stateless mode — one transport per request, no session continuity. Each
 * request is independently authenticated. State (auth, active org) lives on
 * the API key, not in the server.
 *
 * See `src/core/lib/mcp/` for the discovery + auth + server layers.
 */
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';

import { projectMcpTools } from '@/config/mcp-tools';
import { getClientIp } from '@/core/lib/api/client-ip';
import { edgeRateLimit } from '@/core/lib/api/edge-rate-limit';
import { createLogger } from '@/core/lib/infra/logger';
import {
  authenticateMcpRequest,
  buildAnonymousContext,
  buildWwwAuthenticate,
} from '@/core/lib/mcp/auth';
import {
  buildAuthInfoForInvocation,
  createMcpServer,
} from '@/core/lib/mcp/server';
import type { McpInvocationContext } from '@/core/lib/mcp/types';
import { withSiteScope } from '@/core/lib/site/route-scope';

const logger = createLogger('mcp:route');

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function corsHeaders(): HeadersInit {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'authorization, content-type, mcp-session-id, mcp-protocol-version, last-event-id',
    'Access-Control-Expose-Headers':
      'mcp-session-id, mcp-protocol-version, www-authenticate',
  };
}

function jsonError(
  message: string,
  status: number,
  extraHeaders?: HeadersInit
): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...corsHeaders(),
      ...extraHeaders,
    },
  });
}

const WINDOW_MS = 60_000;
/** Per address, before any credential is read. Hosted clients share their addresses. */
const MAX_REQUESTS_PER_ADDRESS = 600;
/** Per account. Procedures keep their own tighter limits. */
const MAX_REQUESTS_PER_ACCOUNT = 300;
/** The largest upload tool takes 8 MB, which base64 makes a third longer. */
const MAX_BODY_BYTES = 12 * 1024 * 1024;
const MAX_BATCH = 20;

const tooManyRequests = () =>
  jsonError('Too many requests', 429, { 'Retry-After': '60' });

/** The parsed body, or the answer that refuses it. */
async function readBody(
  request: Request
): Promise<{ body: unknown } | { refused: Response }> {
  const tooLarge = () => ({
    refused: jsonError('Request body is too large', 413),
  });
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES)
    return tooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body)
    for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_BODY_BYTES) return tooLarge();
      chunks.push(chunk);
    }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return { refused: jsonError('Request body is not valid JSON', 400) };
  }
  if (Array.isArray(body) && body.length > MAX_BATCH)
    return {
      refused: jsonError(`A batch may hold at most ${MAX_BATCH} messages`, 400),
    };
  return { body };
}

export async function OPTIONS(): Promise<Response> {
  return new Response(null, { status: 204, headers: corsHeaders() });
}

// Tools run inside the brand's scope, as the same actions do for a browser.
const handle = (request: Request) =>
  withSiteScope(request, () => answer(request));

async function answer(request: Request): Promise<Response> {
  const address = 'mcp:' + getClientIp(request.headers);
  if (!(await edgeRateLimit(address, WINDOW_MS, MAX_REQUESTS_PER_ADDRESS)))
    return tooManyRequests();

  // Dev-only: unauthenticated requests get an anonymous context so agents
  // can test the logged-out experience (public tools work, protected ones
  // fail with UNAUTHORIZED). In production a missing header must stay a 401
  // with the WWW-Authenticate challenge — that's what triggers MCP clients'
  // OAuth login popup.
  const hasAuthHeader = Boolean(request.headers.get('authorization'));
  if (!hasAuthHeader && process.env.NODE_ENV !== 'production') {
    return runMcp(request, buildAnonymousContext(request));
  }

  const authResult = await authenticateMcpRequest(request);
  if (!authResult.ok) {
    // The WWW-Authenticate challenge on 401 is what makes MCP clients
    // (Claude Code, claude.ai) automatically launch the OAuth login popup.
    const challenge =
      authResult.status === 401
        ? { 'WWW-Authenticate': buildWwwAuthenticate() }
        : undefined;
    return jsonError(authResult.message, authResult.status, challenge);
  }

  const account = 'mcp-user:' + authResult.context.user?.id;
  if (!(await edgeRateLimit(account, WINDOW_MS, MAX_REQUESTS_PER_ACCOUNT)))
    return tooManyRequests();

  return runMcp(request, authResult.context);
}

async function runMcp(
  request: Request,
  context: McpInvocationContext
): Promise<Response> {
  // Stateless: there is no stream to open and no session to end. Clients expect a 405 here.
  if (request.method !== 'POST')
    return jsonError('Method not allowed', 405, { Allow: 'POST, OPTIONS' });
  const read = await readBody(request);
  if ('refused' in read) return read.refused;

  // Server AND transport are per-request: Server.connect() binds one
  // transport, so a shared Server races under concurrency. The expensive
  // registry is cached inside createMcpServer.
  const server = await createMcpServer(projectMcpTools);
  // Stateless + JSON mode: the response body is fully materialised before
  // handleRequest resolves, so closing the transport afterwards is safe.
  // (SSE mode would return a live stream that our `finally` close truncates.)
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    const authInfo = buildAuthInfoForInvocation(context, '<redacted>');
    const response = await transport.handleRequest(request, {
      authInfo,
      parsedBody: read.body,
    });

    // Merge CORS headers onto the transport's response.
    const merged = new Headers(response.headers);
    for (const [k, v] of Object.entries(corsHeaders()))
      merged.set(k, v as string);
    return new Response(response.body, {
      status: response.status,
      headers: merged,
    });
  } catch (err) {
    logger.error('MCP transport error', { error: String(err) });
    return jsonError('Internal MCP server error', 500);
  } finally {
    // Stateless: both are per-request — free the transport's in-memory state
    // and the server bound to it.
    void server.close().catch(() => undefined);
    void transport.close().catch(() => undefined);
  }
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
