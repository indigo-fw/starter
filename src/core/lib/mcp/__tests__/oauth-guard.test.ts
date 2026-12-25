// @vitest-environment node
import { mcpOAuthGuard } from '../oauth-guard';
import { isSafeRedirect } from '../redirect-uri';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { mcp } from 'better-auth/plugins';
import { createHash, randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const allows = vi.hoisted(() => vi.fn(async (_userId: string) => true));
const impersonated = vi.hoisted(() => vi.fn((_session: unknown) => false));
vi.mock('@/core/lib/auth/guest-history', () => ({
  isImpersonation: impersonated,
}));
vi.mock('@/core/lib/auth/session-policy', () => ({ allowsAutomation: allows }));

const ORIGIN = 'http://localhost:4000';
const REDIRECT = 'http://127.0.0.1:9999/callback';
type Row = Record<string, unknown>;

function setup() {
  const tables: Record<string, Row[]> = {
    user: [],
    session: [] as Row[],
    account: [],
    verification: [],
    oauthApplication: [],
    oauthAccessToken: [],
    oauthConsent: [],
  };
  const pages = { loginPage: '/login', consentPage: '/oauth/consent' };
  const auth = betterAuth({
    baseURL: ORIGIN,
    secret: 'synthetic-secret-for-the-agent-sign-in-test',
    database: memoryAdapter(tables),
    emailAndPassword: { enabled: true },
    rateLimit: { enabled: false },
    plugins: [
      mcpOAuthGuard(pages),
      mcp({
        loginPage: pages.loginPage,
        oidcConfig: {
          ...pages,
          requirePKCE: true,
          allowPlainCodeChallengeMethod: false,
        },
      }),
    ],
  });
  const call = (
    path: string,
    init: { body?: unknown; form?: Row; cookie?: string } = {}
  ) =>
    auth.handler(
      new Request(`${ORIGIN}/api/auth${path}`, {
        method: init.body || init.form ? 'POST' : 'GET',
        headers: {
          origin: ORIGIN,
          ...(init.cookie ? { cookie: init.cookie } : {}),
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(init.form
            ? { 'content-type': 'application/x-www-form-urlencoded' }
            : {}),
        },
        body: init.form
          ? new URLSearchParams(init.form as Record<string, string>)
          : init.body
            ? JSON.stringify(init.body)
            : undefined,
      })
    );
  async function member(name: string) {
    const response = await call('/sign-up/email', {
      body: { name, email: name + '@example.test', password: 'synthetic-pass' },
    });
    return response.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
  }
  async function register(changes: Row = {}) {
    const response = await call('/mcp/register', {
      body: {
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'none',
        client_name: 'Tool',
        ...changes,
      },
    });
    return { status: response.status, client: (await response.json()) as Row };
  }
  const verifier = randomBytes(32).toString('base64url');
  const authorize = (
    clientId: unknown,
    cookie?: string,
    changes: Record<string, string> = {}
  ) =>
    call(
      '/mcp/authorize?' +
        new URLSearchParams({
          client_id: String(clientId),
          response_type: 'code',
          redirect_uri: REDIRECT,
          code_challenge: createHash('sha256')
            .update(verifier)
            .digest('base64url'),
          code_challenge_method: 'S256',
          state: 'state-1',
          scope: 'openid offline_access',
          ...changes,
        }),
      { cookie }
    );
  const exchange = (code: string, clientId: unknown) =>
    call('/mcp/token', {
      form: {
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      },
    });
  return { tables, call, member, register, authorize, exchange };
}

const target = (response: Response) =>
  new URL(response.headers.get('location') ?? '', ORIGIN);

beforeEach(() => {
  allows.mockReset().mockResolvedValue(true);
  impersonated.mockReset().mockReturnValue(false);
});

it.each([
  ['https://claude.ai/api/mcp/auth_callback', true],
  ['http://localhost:3118/callback', true],
  ['http://127.0.0.1/cb', true],
  ['http://[::1]:80/cb', true],
  ['cursor://anysphere.cursor-retrieval/oauth/callback', true],
  ['http://example.test/cb', false],
  ['http://localhost.example.test/cb', false],
  ['javascript:alert(1)', false],
  ['JavaScript:alert(1)', false],
  ['data:text/html,x', false],
  ['https://user:pass@example.test/cb', false],
  ['https://example.test/a,https://other.test/b', false],
  ['https://example.test/#x', false],
  ['/callback', false],
  ['https://example.test/' + 'x'.repeat(500), false],
  [undefined, false],
])('judges the redirect address %s', (value, safe) => {
  expect(isSafeRedirect(value)).toBe(safe);
});

describe('registration', () => {
  it('refuses unsafe addresses and names a client without a name', async () => {
    const { register, tables } = setup();
    for (const redirect_uris of [
      [],
      'https://example.test',
      ['javascript:alert(1)'],
      [REDIRECT, 'http://example.test'],
      Array.from({ length: 11 }, () => REDIRECT),
    ])
      expect(await register({ redirect_uris })).toMatchObject({
        status: 400,
        client: { error: 'invalid_redirect_uri' },
      });
    expect(
      await register({ metadata: { note: 'x'.repeat(3000) } })
    ).toMatchObject({ status: 400 });
    expect(tables.oauthApplication).toHaveLength(0);

    await register({ client_name: undefined });
    await register({ client_name: '  A\u202e\n b ' });
    expect(tables.oauthApplication!.map((row) => row.name)).toEqual([
      'MCP client',
      'A b',
    ]);
  });
});

describe('sign-in of an agent', () => {
  it('never gives a code to a link alone, and gives one after the owner allows it', async () => {
    const { member, register, authorize, exchange, call, tables } = setup();
    const owner = await member('owner');
    const { client } = await register();

    const asked = target(await authorize(client.client_id, owner));
    expect(asked.origin + asked.pathname).toBe(ORIGIN + '/oauth/consent');
    const waiting = asked.searchParams.get('consent_code')!;
    // The page's own code is worthless until the owner answers.
    const early = await exchange(waiting, client.client_id);
    expect(early.status).toBe(400);
    expect(await early.json()).toMatchObject({ error: 'invalid_grant' });
    expect(tables.oauthAccessToken).toHaveLength(0);

    const stranger = await member('stranger');
    for (const cookie of [stranger, undefined])
      expect(
        (
          await call('/oauth2/consent', {
            body: { accept: true, consent_code: waiting },
            cookie,
          })
        ).status
      ).toBeGreaterThanOrEqual(401);

    const allowed = await call('/oauth2/consent', {
      body: { accept: true, consent_code: waiting },
      cookie: owner,
    });
    const back = new URL(
      ((await allowed.json()) as { redirectURI: string }).redirectURI
    );
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get('state')).toBe('state-1');
    const code = back.searchParams.get('code')!;
    expect(code).not.toBe(waiting);

    const first = await exchange(code, client.client_id);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: expect.any(String),
    });
    expect((await exchange(code, client.client_id)).status).toBe(401);
  });

  it('asks even when the client wants no question, and ends when the owner refuses', async () => {
    const { member, register, authorize, exchange, call } = setup();
    const owner = await member('owner');
    const { client } = await register();
    const asked = target(
      await authorize(client.client_id, owner, { prompt: 'none' })
    );
    expect(asked.pathname).toBe('/oauth/consent');
    const code = asked.searchParams.get('consent_code')!;
    const refused = await call('/oauth2/consent', {
      body: { accept: false, consent_code: code },
      cookie: owner,
    });
    expect(await refused.json()).toMatchObject({
      redirectURI: expect.stringContaining('error=access_denied'),
    });
    expect((await exchange(code, client.client_id)).status).toBe(401);
  });

  it('sends a visitor to the login page and back to the question', async () => {
    const { register, authorize } = setup();
    const { client } = await register();
    const login = target(await authorize(client.client_id));
    expect(login.pathname).toBe('/login');
    const back = new URL(login.searchParams.get('callbackUrl')!, ORIGIN);
    expect(back.pathname).toBe('/oauth/consent');
    expect(back.searchParams.get('client_id')).toBe(client.client_id);
    expect(back.searchParams.get('state')).toBe('state-1');
  });

  it('refuses accounts whose policy forbids agents, at every step', async () => {
    const { member, register, authorize, call, exchange } = setup();
    const owner = await member('owner');
    const { client } = await register();
    const code = target(
      await authorize(client.client_id, owner)
    ).searchParams.get('consent_code')!;
    allows.mockResolvedValue(false);
    const answer = await call('/oauth2/consent', {
      body: { accept: true, consent_code: code },
      cookie: owner,
    });
    expect(answer.status).toBe(403);
    expect((await exchange(code, client.client_id)).status).toBe(400);
    const page = target(await authorize(client.client_id, owner));
    expect(page.pathname + page.search).toBe('/oauth/consent?refused=1');
  });

  it('refuses a staff member who is signed in as the owner', async () => {
    const { member, register, authorize, call, tables } = setup();
    const owner = await member('owner');
    const { client } = await register();
    const code = target(
      await authorize(client.client_id, owner)
    ).searchParams.get('consent_code')!;
    impersonated.mockReturnValue(true);
    const answer = await call('/oauth2/consent', {
      body: { accept: true, consent_code: code },
      cookie: owner,
    });
    expect(answer.status).toBe(403);
    const page = target(await authorize(client.client_id, owner));
    expect(page.pathname + page.search).toBe('/oauth/consent?refused=1');
    expect(tables.oauthAccessToken).toHaveLength(0);
  });

  it('refuses a plain or missing challenge and an address that was not registered', async () => {
    const { member, register, authorize, tables } = setup();
    const owner = await member('owner');
    const { client } = await register();
    for (const changes of [
      { code_challenge_method: 'plain' },
      { code_challenge: '' },
    ] as Record<string, string>[])
      expect(
        target(
          await authorize(client.client_id, owner, changes)
        ).searchParams.get('error')
      ).toBe('invalid_request');
    expect(
      (
        await authorize(client.client_id, owner, {
          redirect_uri: 'https://example.test/other',
        })
      ).status
    ).toBe(400);
    // A client stored before the guard existed.
    tables.oauthApplication![0]!.redirectUrls = 'javascript:alert(1)';
    expect(
      (
        await authorize(client.client_id, owner, {
          redirect_uri: 'javascript:alert(1)',
        })
      ).status
    ).toBe(400);
  });
});

describe('refresh', () => {
  async function granted(changes: Row = {}) {
    const app = setup();
    const owner = await app.member('owner');
    const { client } = await app.register(changes);
    const code = target(
      await app.authorize(client.client_id, owner)
    ).searchParams.get('consent_code')!;
    const allowed = await app.call('/oauth2/consent', {
      body: { accept: true, consent_code: code },
      cookie: owner,
    });
    const { redirectURI } = (await allowed.json()) as { redirectURI: string };
    const secret = client.client_secret
      ? { client_secret: client.client_secret }
      : {};
    const refresh = (form: Row = {}) =>
      app.call('/mcp/token', {
        form: {
          grant_type: 'refresh_token',
          refresh_token: app.tables.oauthAccessToken![0]!.refreshToken,
          client_id: client.client_id,
          ...form,
        },
      });
    return { ...app, client, secret, redirectURI, refresh };
  }
  async function connected(changes: Row = {}) {
    const app = await granted(changes);
    const code = new URL(app.redirectURI).searchParams.get('code')!;
    if (app.client.client_secret) {
      // The helper sends no secret, so store the token a confidential client would hold.
      app.tables.oauthAccessToken!.push({
        id: 'token',
        accessToken: 'a',
        refreshToken: 'r',
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
        refreshTokenExpiresAt: new Date(Date.now() + 7 * 86_400_000),
        clientId: app.client.client_id,
        userId: app.tables.user![0]!.id,
        scopes: 'openid offline_access',
      });
    } else
      expect((await app.exchange(code, app.client.client_id)).status).toBe(200);
    return app;
  }

  it('renews the access and retires the used token after a short grace', async () => {
    const { refresh, tables } = await connected();
    const response = await refresh();
    expect(response.status).toBe(200);
    expect(tables.oauthAccessToken).toHaveLength(2);
    const [used, fresh] = tables.oauthAccessToken!;
    expect(fresh!.refreshToken).not.toBe(used!.refreshToken);
    const left = Number(used!.refreshTokenExpiresAt) - Date.now();
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(60_000);
    // Using it again never extends the grace.
    const limit = Number(used!.refreshTokenExpiresAt);
    await refresh();
    expect(Number(used!.refreshTokenExpiresAt)).toBe(limit);
    used!.refreshTokenExpiresAt = new Date(Date.now() - 1);
    expect((await refresh()).status).toBe(401);
  });

  it('refuses a disabled client, a closed account and another client', async () => {
    const { refresh, tables } = await connected();
    expect((await refresh({ client_id: 'other' })).status).toBe(401);
    allows.mockResolvedValue(false);
    expect(await (await refresh()).json()).toMatchObject({
      error: 'invalid_grant',
    });
    allows.mockResolvedValue(true);
    tables.oauthApplication![0]!.disabled = true;
    expect((await refresh()).status).toBe(401);
    expect(tables.oauthAccessToken).toHaveLength(1);
  });

  it('demands the secret of a confidential client', async () => {
    const { refresh, secret } = await connected({
      token_endpoint_auth_method: 'client_secret_post',
    });
    expect((await refresh()).status).toBe(401);
    expect((await refresh({ client_secret: 'wrong' })).status).toBe(401);
    expect((await refresh(secret)).status).toBe(200);
  });
});
