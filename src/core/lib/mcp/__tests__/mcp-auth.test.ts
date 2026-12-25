/**
 * MCP auth tests — API-key path (via the pluggable verifier), OAuth
 * fallback, scope enforcement, and failure ordering.
 */
import { MCP_SCOPE, authenticateMcpRequest } from '../auth';
import { registerMcpKeyVerifier } from '../key-verifier';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// authenticateApiKey lazily imports the generated module to trigger verifier
// registration — neutralise it; tests register verifiers directly.
vi.mock('@/generated/module-mcp', () => ({ moduleMcpTools: [] }));

// Chainable drizzle-ish select mock: each `db.select()` consumes the next
// row-set from the queue, whatever chain methods follow.
const rowQueue: unknown[][] = [];
vi.mock('@/server/db', () => {
  const chain = () => {
    const rows = rowQueue.shift() ?? [];
    const builder: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'orderBy']) {
      builder[m] = () => builder;
    }
    builder.limit = () => Promise.resolve(rows);
    return builder;
  };
  return { db: { select: chain } };
});

const automation = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/core/lib/auth/session-policy', () => ({
  allowsAutomation: automation,
}));
const getMcpSessionMock = vi.fn();
vi.mock('@/lib/auth', () => ({
  auth: {
    api: { getMcpSession: (...args: unknown[]) => getMcpSessionMock(...args) },
  },
}));

const USER_ROW = {
  id: 'user-1',
  email: 'agent@test.local',
  role: 'user',
  banned: false,
  emailVerified: true,
  createdAt: new Date('2026-01-01'),
};

const TOKEN = {
  userId: 'user-1',
  clientId: 'client-1',
  accessTokenExpiresAt: new Date(Date.now() + 60_000),
};
const CLIENT_ROW = { disabled: false };

function req(token?: string): Request {
  return new Request('http://test.local/api/mcp', {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

beforeEach(() => {
  automation.mockReset().mockResolvedValue(true);
  rowQueue.length = 0;
  getMcpSessionMock.mockReset();
  getMcpSessionMock.mockResolvedValue(null);
  registerMcpKeyVerifier(async () => null); // default: token unknown
});

describe('bearer extraction', () => {
  it('rejects missing and empty bearer tokens', async () => {
    const missing = await authenticateMcpRequest(req());
    expect(missing).toMatchObject({
      ok: false,
      error: 'missing-bearer',
      status: 401,
    });

    const empty = await authenticateMcpRequest(req('   '));
    expect(empty).toMatchObject({ ok: false, error: 'missing-bearer' });
  });
});

describe('API-key path', () => {
  it('authenticates a valid superkey (null scopes) as the key creator in the key org', async () => {
    registerMcpKeyVerifier(async (token) =>
      token === 'sk_good'
        ? {
            apiKeyId: 'key-1',
            organizationId: 'org-9',
            userId: 'user-1',
            scopes: null,
          }
        : null
    );
    rowQueue.push([USER_ROW]); // loadUser

    const result = await authenticateMcpRequest(req('sk_good'));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.method).toBe('api-key');
      expect(result.apiKeyId).toBe('key-1');
      expect(result.context.via).toEqual({
        method: 'api-key',
        credentialId: 'key-1',
      });
      expect(result.context.organizationId).toBe('org-9');
      expect(result.context.user?.email).toBe('agent@test.local');
      expect(result.context.user?.createdAt).toBe(
        new Date('2026-01-01').toISOString()
      );
    }
  });

  it('enforces the mcp:invoke scope — and does NOT degrade to OAuth', async () => {
    registerMcpKeyVerifier(async () => ({
      apiKeyId: 'key-1',
      organizationId: 'org-9',
      userId: 'user-1',
      scopes: ['read:posts'], // valid key, wrong scope
    }));
    getMcpSessionMock.mockResolvedValue({ userId: 'user-1' }); // OAuth would succeed…

    const result = await authenticateMcpRequest(req('sk_scoped'));
    expect(result).toMatchObject({
      ok: false,
      error: 'missing-scope',
      status: 403,
    });
    expect(getMcpSessionMock).not.toHaveBeenCalled(); // …but must never be consulted
  });

  it('accepts scoped keys that carry mcp:invoke', async () => {
    registerMcpKeyVerifier(async () => ({
      apiKeyId: 'key-1',
      organizationId: 'org-9',
      userId: 'user-1',
      scopes: [MCP_SCOPE],
    }));
    rowQueue.push([USER_ROW]);
    const result = await authenticateMcpRequest(req('sk_scoped'));
    expect(result.ok).toBe(true);
  });

  it('lets only an issued key past the automation policy, and carries its read-only mark', async () => {
    automation.mockResolvedValue(false);
    const key = {
      apiKeyId: 'key-1',
      organizationId: 'org-9',
      userId: 'user-1',
      scopes: [MCP_SCOPE],
      readOnly: true,
    };
    registerMcpKeyVerifier(async () => key);
    rowQueue.push([USER_ROW]);
    expect(await authenticateMcpRequest(req('sk_own'))).toMatchObject({
      ok: false,
      error: 'automation-refused',
      status: 403,
    });
    registerMcpKeyVerifier(async () => ({ ...key, approved: true }));
    rowQueue.push([USER_ROW]);
    expect(await authenticateMcpRequest(req('sk_issued'))).toMatchObject({
      ok: true,
      context: { readOnly: true },
    });
    rowQueue.push([{ ...USER_ROW, banned: true }]);
    expect(await authenticateMcpRequest(req('sk_issued'))).toMatchObject({
      error: 'user-banned',
    });
  });

  it('rejects banned key owners', async () => {
    registerMcpKeyVerifier(async () => ({
      apiKeyId: 'key-1',
      organizationId: 'org-9',
      userId: 'user-1',
      scopes: null,
    }));
    rowQueue.push([{ ...USER_ROW, banned: true }]);
    const result = await authenticateMcpRequest(req('sk_banned'));
    expect(result).toMatchObject({
      ok: false,
      error: 'user-banned',
      status: 403,
    });
  });
});

describe('OAuth fallback', () => {
  it('falls back to OAuth when the token is not a known API key', async () => {
    getMcpSessionMock.mockResolvedValue(TOKEN);
    rowQueue.push([CLIENT_ROW], [USER_ROW]); // loadUser
    rowQueue.push([{ organizationId: 'org-personal' }]); // oldest membership

    const result = await authenticateMcpRequest(req('oauth_token'));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.method).toBe('oauth');
      expect(result.context.organizationId).toBe('org-personal');
      expect(result.context.via).toEqual({
        method: 'oauth',
        credentialId: 'client-1',
      });
    }
  });

  it('fails with no-org when the OAuth user has no membership', async () => {
    getMcpSessionMock.mockResolvedValue(TOKEN);
    rowQueue.push([CLIENT_ROW], [USER_ROW]);
    rowQueue.push([]); // no membership rows

    const result = await authenticateMcpRequest(req('oauth_token'));
    expect(result).toMatchObject({ ok: false, error: 'no-org', status: 403 });
  });

  it.each([
    ['expired', { accessTokenExpiresAt: new Date(Date.now() - 1) }, CLIENT_ROW],
    ['without an expiry', { accessTokenExpiresAt: null }, CLIENT_ROW],
    ['of a disabled client', {}, { disabled: true }],
    ['of a removed client', {}, undefined],
  ])('refuses a token %s', async (_, change, client) => {
    getMcpSessionMock.mockResolvedValue({ ...TOKEN, ...change });
    rowQueue.push(
      client ? [client] : [],
      [USER_ROW],
      [{ organizationId: 'o' }]
    );
    expect(await authenticateMcpRequest(req('oauth_token'))).toMatchObject({
      ok: false,
      error: 'invalid-key',
      status: 401,
    });
  });

  it('refuses a banned owner and an owner who no longer exists', async () => {
    getMcpSessionMock.mockResolvedValue(TOKEN);
    rowQueue.push([CLIENT_ROW], [{ ...USER_ROW, banned: true }]);
    expect(await authenticateMcpRequest(req('oauth_token'))).toMatchObject({
      error: 'user-banned',
      status: 403,
    });
    rowQueue.push([CLIENT_ROW], []);
    expect(await authenticateMcpRequest(req('oauth_token'))).toMatchObject({
      error: 'user-missing',
      status: 401,
    });
  });

  it('returns invalid-key when neither path recognises the token', async () => {
    const result = await authenticateMcpRequest(req('garbage'));
    expect(result).toMatchObject({
      ok: false,
      error: 'invalid-key',
      status: 401,
    });
  });

  it('treats getMcpSession exceptions as invalid credentials, not 500s', async () => {
    getMcpSessionMock.mockRejectedValue(new Error('oidc table missing'));
    const result = await authenticateMcpRequest(req('boom'));
    expect(result).toMatchObject({ ok: false, error: 'invalid-key' });
  });
});

it.each(['api-key', 'oauth'])(
  'denies %s for an owner under an automation hold',
  async (method) => {
    automation.mockResolvedValue(false);
    getMcpSessionMock.mockResolvedValue(TOKEN);
    if (method === 'api-key')
      registerMcpKeyVerifier(async () => ({
        apiKeyId: 'k',
        organizationId: 'org',
        userId: USER_ROW.id,
        scopes: [MCP_SCOPE],
      }));
    if (method === 'oauth') rowQueue.push([CLIENT_ROW]);
    rowQueue.push([USER_ROW], [{ organizationId: 'org' }]);
    expect(await authenticateMcpRequest(req('fixture'))).toMatchObject({
      // Not 401: that would send the client into the same login again.
      ok: false,
      error: 'automation-refused',
      status: 403,
    });
    expect(automation).toHaveBeenCalledWith(USER_ROW.id);
    if (method === 'api-key') expect(getMcpSessionMock).not.toHaveBeenCalled();
  }
);
