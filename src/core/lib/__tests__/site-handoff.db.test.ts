import { siteHandoff } from '../site/handoff-plugin';
import {
  setRegisteredSites,
  siteHosts,
  trustedSiteOrigins,
} from '../site/registry';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { admin } from 'better-auth/plugins';
import { and, eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { createHash } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import type { DrizzleDB } from '@/server/db';
import * as schema from '@/server/db/schema';
import { session, user, verification } from '@/server/db/schema/auth';
import { siteMembers } from '@/server/db/schema/site-members';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const runtime = vi.hoisted(() => ({ db: undefined as DrizzleDB | undefined }));
vi.mock('@/server/db', () => ({
  get db() {
    if (!runtime.db) throw new Error('Missing synthetic DB');
    return runtime.db;
  },
}));

const FLIRT = 'http://alpha.test';
const ROLE = 'http://roleplay.test';
const ALIAS = 'http://members.roleplay.test';
const SITES = [
  { id: 'alpha', name: 'Alpha', origins: [FLIRT] },
  { id: 'roleplay', name: 'Roleplay', origins: [ROLE, ALIAS] },
];
let client: ReturnType<typeof postgres>;
let auth: ReturnType<typeof createAuth>;
const emails: string[] = [];
const codes = new Set<string>();
let onCreate: (() => Promise<void>) | undefined;
function identifier(url: URL) {
  const code = url.searchParams.get('code');
  if (!code) throw Error('Missing synthetic handoff code');
  return 'site-handoff:' + createHash('sha256').update(code).digest('hex');
}
const sent: { email: string; url: string }[] = [];
function db() {
  if (!runtime.db) throw new Error('Missing synthetic DB');
  return runtime.db;
}
function createAuth() {
  return betterAuth({
    database: drizzleAdapter(db(), { provider: 'pg', schema }),
    secret: 'synthetic-site-handoff-secret-0123456789abcdef',
    // As in src/lib/auth.ts: links follow the request's brand.
    baseURL: { allowedHosts: siteHosts(), fallback: FLIRT },
    emailAndPassword: {
      enabled: true,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user: account, url }) => {
        sent.push({ email: account.email, url });
      },
    },
    advanced: {
      database: { generateId: () => crypto.randomUUID() },
      // Better Auth skips origin checks under a test runner; keep production behaviour.
      disableOriginCheck: false,
    },
    databaseHooks: {
      session: {
        create: {
          // Better Auth defers after hooks until the request adapter finishes.
          before: async () => {
            await onCreate?.();
          },
        },
      },
    },
    plugins: [siteHandoff(), admin()],
    trustedOrigins: () => trustedSiteOrigins(),
  });
}

/** Minimal per-origin cookie jar. */
type Jar = Map<string, string>;
function store(jar: Jar, response: Response) {
  for (const header of response.headers.getSetCookie()) {
    const [pair = ''] = header.split(';');
    const index = pair.indexOf('=');
    const name = pair.slice(0, index);
    const value = pair.slice(index + 1);
    if (/max-age=0/i.test(header) || value === '') jar.delete(name);
    else jar.set(name, value);
  }
}
function cookieHeader(jar: Jar) {
  return [...jar].map(([k, v]) => k + '=' + v).join('; ');
}
async function call(url: string, jar: Jar, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (jar.size) headers.set('cookie', cookieHeader(jar));
  const response = await auth.handler(new Request(url, { ...init, headers }));
  store(jar, response);
  return response;
}
function location(response: Response): URL {
  const value = response.headers.get('location');
  expect(response.status).toBe(302);
  expect(value).toBeTruthy();
  if (!value) throw Error('Missing redirect');
  const redirect = new URL(value);
  if (redirect.searchParams.has('code')) codes.add(identifier(redirect));
  return redirect;
}

beforeAll(() => {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('Test DB required');
  const url = new URL(raw);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local DB required');
  client = postgres(raw, { max: 4 });
  runtime.db = drizzle(client, { schema }) as unknown as DrizzleDB;
  setRegisteredSites(SITES);
  auth = createAuth();
});
beforeEach(() => {
  setRegisteredSites(SITES);
});
afterAll(async () => {
  const rows = await db()
    .select({ id: user.id })
    .from(user)
    .where(inArray(user.email, emails))
    .limit(100);
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    await db().delete(user).where(inArray(user.id, ids));
    await db()
      .delete(userWriteFences)
      .where(inArray(userWriteFences.userId, ids));
  }
  if (codes.size)
    await db()
      .delete(verification)
      .where(inArray(verification.identifier, [...codes]));
  setRegisteredSites(null);
  await client.end();
});

async function signedInCustomer() {
  const email = 'handoff-' + crypto.randomUUID() + '@example.test';
  emails.push(email);
  await auth.api.signUpEmail({
    body: { email, password: 'Synthetic-password-123', name: 'Synthetic' },
  });
  const jar: Jar = new Map();
  const signIn = await call(FLIRT + '/api/auth/sign-in/email', jar, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: FLIRT },
    body: JSON.stringify({ email, password: 'Synthetic-password-123' }),
  });
  expect(signIn.status).toBe(200);
  const [row] = await db()
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, email))
    .limit(1);
  if (!row) throw Error('Missing signed-in account');
  const baseline = (
    await db()
      .select()
      .from(session)
      .where(eq(session.userId, row.id))
      .limit(20)
  ).length;
  return { email, userId: row.id, source: jar, baseline };
}

async function startOnRoleplay(returnPath = '/account/rewards') {
  const target: Jar = new Map();
  const start = await call(
    ROLE +
      '/api/auth/site-handoff/start?source=alpha&return=' +
      encodeURIComponent(returnPath),
    target
  );
  const authorize = location(start);
  const state = authorize.searchParams.get('state');
  if (!state) throw Error('Missing synthetic handoff state');
  return { target, authorize, state };
}

async function sessionsOf(userId: string) {
  return db()
    .select()
    .from(session)
    .where(eq(session.userId, userId))
    .limit(20);
}

it('signs the same account in on the second brand with a new local session and one membership', async () => {
  const customer = await signedInCustomer();
  const { target, authorize, state } = await startOnRoleplay();
  expect(authorize.origin).toBe(FLIRT);
  expect(authorize.searchParams.get('target')).toBe('roleplay');
  expect(target.has('indigo_site_handoff')).toBe(true);

  const callbackUrl = location(
    await call(authorize.toString(), customer.source)
  );
  expect(callbackUrl.origin).toBe(ROLE);
  expect(callbackUrl.searchParams.get('state')).toBe(state);
  expect(callbackUrl.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]{43}$/);

  const landed = location(await call(callbackUrl.toString(), target));
  expect(landed.toString()).toBe(ROLE + '/account/rewards');
  expect(target.has('indigo_site_handoff')).toBe(false);

  const me = await call(ROLE + '/api/auth/get-session', target);
  expect(((await me.json()) as { user: { id: string } }).user.id).toBe(
    customer.userId
  );
  expect(await sessionsOf(customer.userId)).toHaveLength(customer.baseline + 1);
  expect(
    await db()
      .select()
      .from(user)
      .where(eq(user.email, customer.email))
      .limit(5)
  ).toHaveLength(1);
  expect(
    await db()
      .select()
      .from(siteMembers)
      .where(
        and(
          eq(siteMembers.userId, customer.userId),
          eq(siteMembers.siteId, 'roleplay')
        )
      )
      .limit(5)
  ).toHaveLength(1);
});

it('consumes a code once: a replay with the same browser state signs nobody in', async () => {
  const customer = await signedInCustomer();
  const { target, authorize } = await startOnRoleplay();
  const saved = new Map(target);
  const callbackUrl = location(
    await call(authorize.toString(), customer.source)
  );
  location(await call(callbackUrl.toString(), target));
  const replay = location(await call(callbackUrl.toString(), saved));
  expect(replay.searchParams.get('site_handoff')).toBe('expired');
  expect(await sessionsOf(customer.userId)).toHaveLength(customer.baseline + 1);
});

it('refuses a code in a browser that did not start the handoff (login CSRF)', async () => {
  const customer = await signedInCustomer();
  const { authorize } = await startOnRoleplay();
  const callbackUrl = location(
    await call(authorize.toString(), customer.source)
  );
  const victim: Jar = new Map();
  const blocked = location(await call(callbackUrl.toString(), victim));
  expect(blocked.searchParams.get('site_handoff')).toBe('invalid_state');
  expect(blocked.pathname).toBe('/login');
  expect(blocked.searchParams.has('callbackUrl')).toBe(false);
  expect(blocked.searchParams.has('code')).toBe(false);
  expect(victim.has('better-auth.session_token')).toBe(false);
  // A victim with their own pending handoff still cannot redeem someone else's code.
  const own = await startOnRoleplay();
  const crossed = new URL(callbackUrl);
  crossed.searchParams.set('state', own.state);
  const mixed = location(await call(crossed.toString(), own.target));
  expect(mixed.searchParams.get('site_handoff')).toBe('invalid');
  expect(own.target.has('better-auth.session_token')).toBe(false);
  expect(await sessionsOf(customer.userId)).toHaveLength(customer.baseline);
});

it('sends a customer without a source session back to sign in locally', async () => {
  const { target, authorize } = await startOnRoleplay('/chat');
  const callbackUrl = location(await call(authorize.toString(), new Map()));
  expect(callbackUrl.searchParams.get('error')).toBe('login_required');
  expect(callbackUrl.searchParams.get('code')).toBeNull();
  const back = location(await call(callbackUrl.toString(), target));
  expect(back.pathname).toBe('/login');
  expect(back.searchParams.get('callbackUrl')).toBe('/chat');
  expect(back.searchParams.has('state')).toBe(false);
  expect(back.searchParams.get('site_handoff')).toBe('login_required');
});

it('rejects unregistered sites, unknown hosts and unsafe return paths', async () => {
  const customer = await signedInCustomer();
  const bad = [
    ROLE + '/api/auth/site-handoff/start?source=evil',
    ROLE +
      '/api/auth/site-handoff/start?source=alpha&return=' +
      encodeURIComponent('/de/user/security'),
    ROLE +
      '/api/auth/site-handoff/start?source=alpha&return=' +
      encodeURIComponent('/api/auth/sign-out'),
    ROLE +
      '/api/auth/site-handoff/start?source=alpha&return=' +
      encodeURIComponent('/login'),
    ROLE + '/api/auth/site-handoff/start?source=roleplay',
    'http://evil.test/api/auth/site-handoff/start?source=alpha',
    ROLE +
      '/api/auth/site-handoff/start?source=alpha&return=' +
      encodeURIComponent('//evil.test/x'),
    ROLE +
      '/api/auth/site-handoff/start?source=alpha&return=' +
      encodeURIComponent('https://evil.test/'),
    ROLE +
      '/api/auth/site-handoff/start?source=alpha&return=' +
      encodeURIComponent('/\\evil.test'),
  ];
  for (const url of bad) expect((await call(url, new Map())).status).toBe(400);
  const state = 'A'.repeat(43);
  expect(
    (
      await call(
        FLIRT + '/api/auth/site-handoff/authorize?target=evil&state=' + state,
        customer.source
      )
    ).status
  ).toBe(400);
  expect(
    (
      await call(
        'http://evil.test/api/auth/site-handoff/authorize?target=roleplay&state=' +
          state,
        customer.source
      )
    ).status
  ).toBe(400);
  expect(
    (
      await call(
        FLIRT + '/api/auth/site-handoff/authorize?target=roleplay&state=short',
        customer.source
      )
    ).status
  ).toBe(400);
});

it('refuses an expired code and a banned account', async () => {
  const customer = await signedInCustomer();
  let flow = await startOnRoleplay();
  let callbackUrl = location(
    await call(flow.authorize.toString(), customer.source)
  );
  await db()
    .update(verification)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(verification.identifier, identifier(callbackUrl)));
  expect(
    location(await call(callbackUrl.toString(), flow.target)).searchParams.get(
      'site_handoff'
    )
  ).toBe('expired');

  flow = await startOnRoleplay();
  callbackUrl = location(
    await call(flow.authorize.toString(), customer.source)
  );
  await db()
    .update(user)
    .set({ banned: true })
    .where(eq(user.id, customer.userId));
  expect(
    location(await call(callbackUrl.toString(), flow.target)).searchParams.get(
      'site_handoff'
    )
  ).toBe('unavailable');
  expect(await sessionsOf(customer.userId)).toHaveLength(customer.baseline);
});

it('trusts credentialed auth calls only from registered site origins', async () => {
  const email = 'origin-' + crypto.randomUUID() + '@example.test';
  emails.push(email);
  await auth.api.signUpEmail({
    body: { email, password: 'Synthetic-password-123', name: 'Synthetic' },
  });
  const body = JSON.stringify({ email, password: 'Synthetic-password-123' });
  // Origins are validated on cookie-bearing requests, which is the CSRF case.
  const ok = await call(
    ROLE + '/api/auth/sign-in/email',
    new Map([['probe', '1']]),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ROLE },
      body,
    }
  );
  expect(ok.status).toBe(200);
  const refused = await call(
    ROLE + '/api/auth/sign-in/email',
    new Map([['probe', '1']]),
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://evil.test',
      },
      body,
    }
  );
  expect(refused.status).toBe(403);
});

it('sends password reset links for the brand the customer asked on', async () => {
  const customer = await signedInCustomer();
  const ask = (origin: string, extra: Record<string, string> = {}) =>
    call(origin + '/api/auth/request-password-reset', new Map(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, ...extra },
      body: JSON.stringify({ email: customer.email, redirectTo: '/reset' }),
    });
  expect((await ask(ROLE)).status).toBe(200);
  expect((await ask(FLIRT)).status).toBe(200);
  // A forwarded host outside the registry falls back to the deployment URL;
  // the proxy pins this header to the registered origin before it gets here.
  expect((await ask(ROLE, { 'x-forwarded-host': 'evil.test' })).status).toBe(
    200
  );
  const urls = sent
    .filter((entry) => entry.email === customer.email)
    .map((entry) => new URL(entry.url).origin);
  expect(urls).toEqual([ROLE, FLIRT, FLIRT]);
});

it.each(['sign-out', 'expiry', 'erasure', 'revoked during creation'])(
  'refuses a pending handoff after %s, even with another valid session',
  async (mode) => {
    const customer = await signedInCustomer();
    const { target, authorize } = await startOnRoleplay();
    const url = location(await call(authorize.toString(), customer.source));
    const [code] = await db()
      .select({ value: verification.value })
      .from(verification)
      .where(eq(verification.identifier, identifier(url)))
      .limit(1);
    if (!code) throw Error('Missing synthetic row');
    const record: unknown = JSON.parse(code.value);
    if (
      !record ||
      typeof record !== 'object' ||
      !('sourceSessionId' in record) ||
      typeof record.sourceSessionId !== 'string'
    )
      throw Error('Missing bound source session');
    const original = record.sourceSessionId;
    const sessions = await sessionsOf(customer.userId);
    expect(sessions.some((s) => s.id === original)).toBe(true);
    expect(sessions.some((s) => s.id !== original)).toBe(true);
    expect(url.toString()).not.toContain(original);
    for (const entry of sessions)
      expect(code.value.includes(entry.token)).toBe(false);
    if (mode === 'sign-out') {
      const result = await call(FLIRT + '/api/auth/sign-out', customer.source, {
        method: 'POST',
        headers: { origin: FLIRT },
      });
      expect(result.ok).toBe(true);
    } else if (mode === 'expiry') {
      await db()
        .update(session)
        .set({ expiresAt: new Date(Date.now() - 10000) })
        .where(eq(session.id, original));
    } else if (mode === 'erasure') await blockUserWrites(db(), customer.userId);
    else
      onCreate = async () => {
        await db().delete(session).where(eq(session.id, original));
      };
    const retry = new Map(target);
    try {
      expect(
        location(await call(url.toString(), target)).searchParams.get(
          'site_handoff'
        )
      ).toBe('unavailable');
    } finally {
      onCreate = undefined;
    }
    expect(target.has('better-auth.session_token')).toBe(false);
    expect(
      location(await call(url.toString(), retry)).searchParams.get(
        'site_handoff'
      )
    ).toBe('expired');
    const remaining = await sessionsOf(customer.userId);
    expect(
      remaining.every((row) => sessions.some((s) => s.id === row.id))
    ).toBe(true);
    if (mode === 'revoked during creation' || mode === 'sign-out')
      expect(remaining.some((s) => s.id === original)).toBe(false);
    expect(remaining.some((s) => s.id !== original)).toBe(true);
    expect(
      await db()
        .select()
        .from(siteMembers)
        .where(
          and(
            eq(siteMembers.userId, customer.userId),
            eq(siteMembers.siteId, 'roleplay')
          )
        )
        .limit(1)
    ).toHaveLength(0);
  }
);
it('keeps a different account signed in if the target browser changed while switching', async () => {
  const a = await signedInCustomer(),
    other = await signedInCustomer();
  const { target, authorize } = await startOnRoleplay();
  const url = location(await call(authorize.toString(), a.source));
  const signed = await call(ROLE + '/api/auth/sign-in/email', target, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ROLE },
    body: JSON.stringify({
      email: other.email,
      password: 'Synthetic-password-123',
    }),
  });
  expect(signed.ok).toBe(true);
  expect(
    location(await call(url.toString(), target)).searchParams.get(
      'site_handoff'
    )
  ).toBe('unavailable');
  const me = await call(ROLE + '/api/auth/get-session', target);
  expect(await me.json()).toMatchObject({ user: { id: other.userId } });
  expect(await sessionsOf(a.userId)).toHaveLength(a.baseline);
});

it('keeps state, code and local session on the destination host that started the switch', async () => {
  const customer = await signedInCustomer();
  async function start() {
    const target: Jar = new Map();
    const authorize = location(
      await call(
        ALIAS + '/api/auth/site-handoff/start?source=alpha&return=/account',
        target
      )
    );
    expect(authorize.searchParams.get('targetOrigin')).toBe(ALIAS);
    return { target, authorize };
  }
  const first = await start();
  for (const wrong of [FLIRT, ALIAS + '/other', 'http://unknown.test']) {
    const bad = new URL(first.authorize);
    bad.searchParams.set('targetOrigin', wrong);
    expect((await call(bad.href, customer.source)).status).toBe(400);
  }
  const callback = location(await call(first.authorize.href, customer.source));
  expect(callback.origin).toBe(ALIAS);
  const cross = new URL(callback);
  cross.host = new URL(ROLE).host;
  const refused = location(await call(cross.href, new Map(first.target)));
  expect(refused.searchParams.get('site_handoff')).toBe('invalid_state');
  expect(await sessionsOf(customer.userId)).toHaveLength(customer.baseline);
  const landed = location(await call(callback.href, first.target));
  expect(landed.href).toBe(ALIAS + '/account');
  const me = await call(ALIAS + '/api/auth/get-session', first.target);
  expect(((await me.json()) as { user: { id: string } }).user.id).toBe(
    customer.userId
  );
  const second = await start();
  second.authorize.searchParams.set('targetOrigin', ROLE);
  const switched = location(await call(second.authorize.href, customer.source));
  switched.host = new URL(ALIAS).host;
  const mismatch = location(await call(switched.href, second.target));
  expect(mismatch.searchParams.get('site_handoff')).toBe('invalid');
  expect(await sessionsOf(customer.userId)).toHaveLength(customer.baseline + 1);
});
