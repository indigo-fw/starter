import { blockedAccountPass } from '../auth/block-pass';
import {
  type GuestAccountOptions,
  guestAccounts,
} from '../auth/guest-accounts';
import { guestSessionOwner } from '../auth/guest-session';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { admin } from 'better-auth/plugins';
import { eq, sql } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';
import { z } from 'zod';

import { db } from '@/server/db';
import * as schema from '@/server/db/schema';

// The disposable database has no Redis beside it, and an ended session is announced there.
vi.mock('@/core/lib/infra/redis', async (original) => ({
  ...(await original<typeof import('@/core/lib/infra/redis')>()),
  getPublisher: () => null,
}));

const host = 'sample.test';
const origin = 'http://' + host;
const password = 'Only-for-synthetic-fixtures-61';
const resumeSchema = z.strictObject({
  owner: z.string().uuid(),
  locale: z.string().max(5),
  page: z.enum(['/start', '/plans']),
});
const rules = {
  prefix: 'sample',
  origin: (value) => (value === host ? origin : null),
  organization: async (tx, scope) =>
    scope.host === host
      ? ((await guestSessionOwner(tx, scope))?.organizationId ?? null)
      : null,
  providers: () => ['discord'],
  resume: {
    schema: resumeSchema,
    destination: async (_tx, { resume }) => resume?.page ?? '/',
  },
} satisfies GuestAccountOptions<z.infer<typeof resumeSchema>>;
const pass = blockedAccountPass('sample');
const secret = 'synthetic-guest-accounts-secret-0123456789';
const auth = betterAuth({
  database: drizzleAdapter(db, { provider: 'pg', schema }),
  secret,
  baseURL: origin,
  emailAndPassword: { enabled: true },
  socialProviders: {
    discord: { clientId: 'fixture', clientSecret: 'fixture-secret' },
  },
  rateLimit: { enabled: false },
  advanced: {
    database: { generateId: () => crypto.randomUUID() },
    disableOriginCheck: false,
  },
  plugins: [pass.plugin(), guestAccounts(rules), admin()],
});

function post(
  path: string,
  body: object = {},
  cookie = '',
  headers: Record<string, string> = {}
) {
  return auth.handler(
    new Request(origin + '/api/auth' + path, {
      method: 'POST',
      headers: {
        host,
        origin,
        cookie,
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    })
  );
}
const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
const current = (cookie: string) =>
  auth.api.getSession({ headers: new Headers({ host, cookie }) });
const address = () => crypto.randomUUID() + '@example.invalid';
const signup = (cookie: string, email: string, expected: string) =>
  post('/sign-up/email', { email, password, name: 'Sample' }, cookie, {
    'x-sample-registration': expected,
  });
async function guest() {
  const started = await post('/sign-in/anonymous');
  expect(started.status).toBe(200);
  const cookie = cookies(started);
  const session = await current(cookie);
  if (!session) throw Error('Missing synthetic guest');
  const members = await db
    .select({ org: schema.member.organizationId, role: schema.member.role })
    .from(schema.member)
    .where(eq(schema.member.userId, session.user.id))
    .limit(2);
  return { cookie, id: session.user.id, members };
}
async function owner(id: string) {
  const [row] = await db
    .select({
      email: schema.user.email,
      anonymous: schema.user.isAnonymous,
      verified: schema.user.emailVerified,
      registered: schema.user.registeredAt,
    })
    .from(schema.user)
    .where(eq(schema.user.id, id))
    .limit(1);
  return row;
}

beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local database required');
});
beforeEach(() => {
  vi.stubEnv('DISCORD_CLIENT_ID', 'fixture');
  vi.stubEnv('DISCORD_CLIENT_SECRET', 'fixture-secret');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
afterAll(() => db.$client.end({ timeout: 5 }));

it('gives a visitor one account with one workspace and keeps both at the registration', async () => {
  const g = await guest();
  expect(g.members).toEqual([{ org: expect.any(String), role: 'owner' }]);
  expect(await owner(g.id)).toMatchObject({
    anonymous: true,
    registered: null,
  });
  expect((await post('/sign-in/anonymous', {}, g.cookie)).status).toBe(200);

  const email = address();
  // A page that shows somebody else, or nobody, must not convert this guest.
  for (const expected of ['new', crypto.randomUUID()])
    expect((await signup(g.cookie, email, expected)).status).toBe(409);
  const done = await signup(g.cookie, email, g.id);
  expect(done.status).toBe(200);
  expect(await current(cookies(done))).toMatchObject({
    user: { id: g.id, email },
  });
  expect(await current(g.cookie)).toBeNull();
  expect(await owner(g.id)).toMatchObject({
    email,
    anonymous: false,
    registered: expect.any(Date),
  });
  const members = await db
    .select({ org: schema.member.organizationId, role: schema.member.role })
    .from(schema.member)
    .where(eq(schema.member.userId, g.id))
    .limit(2);
  expect(members).toEqual(g.members);
});

it('refuses other hosts, foreign origins, taken addresses and credential changes of a guest', async () => {
  const refused: Record<string, string>[] = [
    { host: 'other.test' },
    { origin: 'http://other.test' },
    { 'sec-fetch-site': 'cross-site' },
  ];
  for (const headers of refused)
    expect((await post('/sign-in/anonymous', {}, '', headers)).status).toBe(
      403
    );
  const first = await guest();
  const second = await guest();
  const email = address();
  expect((await signup(first.cookie, email, first.id)).status).toBe(200);
  expect(
    (await signup(second.cookie, email.toUpperCase(), second.id)).status
  ).toBe(422);
  expect(
    (await post('/change-email', { newEmail: address() }, second.cookie)).status
  ).toBe(403);
  expect(await owner(second.id)).toMatchObject({ anonymous: true });
});

it('registers a guest with a provider once and continues where the project allows', async () => {
  const g = await guest();
  const begin = (resume: object) =>
    post('/guest-register/social', { provider: 'discord', resume }, g.cookie);
  const wanted = { owner: g.id, locale: 'en', page: '/plans' };
  expect((await begin({ ...wanted, page: '/other' })).ok).toBe(false);
  expect((await begin({ ...wanted, owner: crypto.randomUUID() })).status).toBe(
    403
  );
  const started = await begin(wanted);
  const target = new URL(
    z.object({ url: z.string() }).parse(await started.json()).url
  );
  const callback = origin + '/api/auth/guest-register/callback/discord';
  expect(target.searchParams.get('redirect_uri')).toBe(callback);
  const email = address();
  const provider = vi.fn(async (input: string | URL | Request) =>
    Response.json(
      String(input).endsWith('/token')
        ? { access_token: 'fixture', token_type: 'Bearer' }
        : { id: '4900001', username: 'Sample', email, verified: true }
    )
  );
  vi.stubGlobal('fetch', provider);
  const finish = () =>
    auth.handler(
      new Request(
        callback + '?code=fixture&state=' + target.searchParams.get('state'),
        { headers: { host, cookie: g.cookie + '; ' + cookies(started) } }
      )
    );
  const done = await finish();
  expect(done.headers.get('location')).toBe(origin + '/plans');
  expect(await owner(g.id)).toMatchObject({
    email,
    anonymous: false,
    verified: true,
  });
  expect((await finish()).headers.get('location')).toBe(
    origin + '/register?guestSocial=failed'
  );
  expect(provider).toHaveBeenCalledTimes(2);
});

it('answers a blocked login with a pass of the project and no session', async () => {
  const g = await guest();
  const email = address();
  expect((await signup(g.cookie, email, g.id)).status).toBe(200);
  await db.execute(
    sql`UPDATE "user" SET banned=true,ban_reason='Fixture' WHERE id=${g.id}`
  );
  const refused = await post('/sign-in/email', { email, password });
  expect(refused.status).toBe(403);
  const sent = cookies(refused);
  expect(sent).not.toContain('session_token');
  const value = new RegExp(pass.cookie + '=([^;]+)').exec(sent)?.[1];
  expect(pass.cookie).toBe('sample-blocked');
  const now = Date.now();
  expect(pass.open(secret, value, now)).toBe(g.id);
  expect(pass.open(secret, value, now + 31 * 60_000)).toBeNull();
  expect(pass.open('other-secret', value, now)).toBeNull();
  // Another project of the same server never accepts it.
  expect(blockedAccountPass('other').open(secret, value, now)).toBeNull();
});
