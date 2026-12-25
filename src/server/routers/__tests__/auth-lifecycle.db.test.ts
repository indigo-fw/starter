import { eq, sql } from 'drizzle-orm';
import { afterAll, expect, it, vi } from 'vitest';

import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { inboxLetter } from '@/core/lib/auth/inbox-change';
import { readUserLifecycle } from '@/core/lib/auth/user-lifecycle';
import { enqueueInboxCode } from '@/core/lib/email/queue';
import { registerHook } from '@/core/lib/module/module-hooks';
import { auth } from '@/lib/auth';
import { handleUserCreated } from '@/lib/auth-hooks';
import { db } from '@/server/db';
import { account, session, user, verification } from '@/server/db/schema/auth';
import { authRouter } from '@/server/routers/auth';

// The disposable cluster has no Redis. Preserve the actual invalidation
// path and assert that it publishes the revocation after database commit.
const publish = vi.hoisted(() =>
  vi.fn(async (_channel: string, _payload: string) => 1)
);
vi.mock('@/core/lib/infra/redis', async (original) => ({
  ...(await original<typeof import('@/core/lib/infra/redis')>()),
  getPublisher: () => ({ publish }),
}));
vi.mock('@/core/lib/email/queue', () => ({
  enqueueInboxCode: vi.fn(async () => {}),
}));
vi.mock('@/lib/auth-hooks', () => ({
  handleUserCreated: vi.fn(async () => ({ orgId: null })),
}));
vi.mock('@/core/lib/email', () => ({
  enqueueTemplateEmail: vi.fn(async () => {}),
}));
afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});
it('writes a native signup event in the actual Better Auth user insert and rejects customer lifecycle fields', async () => {
  const started = Date.now();
  const body = {
    email: crypto.randomUUID() + '@example.invalid',
    name: 'Synthetic signup',
    password: 'Synthetic-local-only-65',
    identityOrigin: 'imported',
    isAnonymous: true,
    registeredAt: '2000-01-01T00:00:00Z',
    registrationId: crypto.randomUUID(),
  };
  await expect(auth.api.signUpEmail({ body })).rejects.toThrow(
    'identityOrigin is not allowed to be set'
  );
  const result = await auth.api.signUpEmail({
    body: { email: body.email, name: body.name, password: body.password },
  });
  const current = await db.transaction((tx) =>
    readUserLifecycle(tx, result.user.id)
  );
  expect(current).toMatchObject({ origin: 'native', anonymous: false });
  expect(current.registeredAt).toBeGreaterThanOrEqual(started);
  expect(current.registeredAt).toBeLessThanOrEqual(Date.now());
  expect(current.registrationId).not.toBe(body.registrationId);
  expect(result.user).not.toHaveProperty('registeredAt');
  expect(result.user).not.toHaveProperty('registrationId');
});

it('rolls back the user and signup stamp on credential failure and suppresses after-signup effects', async () => {
  const email = crypto.randomUUID() + '@example.invalid';
  await db.execute(
    sql`CREATE FUNCTION public.synthetic_fail_signup_credential() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic credential storage failure'; END; $$`
  );
  await db.execute(
    sql`CREATE TRIGGER synthetic_fail_signup_credential BEFORE INSERT ON account FOR EACH ROW EXECUTE FUNCTION public.synthetic_fail_signup_credential()`
  );
  try {
    await expect(
      auth.api.signUpEmail({
        body: {
          email,
          name: 'Synthetic rollback',
          password: 'Synthetic-local-only-65',
        },
      })
    ).rejects.toThrow();
    const [row] = await db.execute<{ total: number }>(
      sql`SELECT count(*)::int AS total FROM "user" WHERE email=${email}`
    );
    expect(row?.total).toBe(0);
    expect(handleUserCreated).not.toHaveBeenCalledWith(
      expect.objectContaining({ email })
    );
  } finally {
    await db.execute(
      sql`DROP TRIGGER synthetic_fail_signup_credential ON account`
    );
    await db.execute(
      sql`DROP FUNCTION public.synthetic_fail_signup_credential()`
    );
  }
});

it('does not enqueue verification email if session creation fails after credentials are written', async () => {
  const email = crypto.randomUUID() + '@example.invalid';
  const { enqueueTemplateEmail } = await import('@/core/lib/email');
  await db.execute(
    sql`CREATE FUNCTION public.synthetic_fail_signup_session() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic session storage failure'; END; $$`
  );
  await db.execute(
    sql`CREATE TRIGGER synthetic_fail_signup_session BEFORE INSERT ON session FOR EACH ROW EXECUTE FUNCTION public.synthetic_fail_signup_session()`
  );
  try {
    await expect(
      auth.api.signUpEmail({
        body: {
          email,
          name: 'Synthetic rollback',
          password: 'Synthetic-local-only-65',
        },
      })
    ).rejects.toThrow();
    const [row] = await db.execute<{ total: number }>(
      sql`SELECT count(*)::int AS total FROM "user" WHERE email=${email}`
    );
    expect(row?.total).toBe(0);
    expect(
      vi
        .mocked(enqueueTemplateEmail)
        .mock.calls.some(
          ([to, template]) => to === email && template === 'verify-email'
        )
    ).toBe(false);
    expect(handleUserCreated).not.toHaveBeenCalledWith(
      expect.objectContaining({ email })
    );
  } finally {
    await db.execute(
      sql`DROP TRIGGER synthetic_fail_signup_session ON session`
    );
    await db.execute(sql`DROP FUNCTION public.synthetic_fail_signup_session()`);
  }
});

it('preserves trusted server-only admin creation outside an adapter transaction with a database registration stamp', async () => {
  const result = await auth.api.createUser({
    body: {
      name: 'Synthetic admin-provisioned',
      email: crypto.randomUUID() + '@example.invalid',
      password: 'Synthetic-local-only-65',
    },
  });
  const current = await db.transaction((tx) =>
    readUserLifecycle(tx, result.user.id)
  );
  expect(current).toMatchObject({ origin: 'native', anonymous: false });
  expect(current.registrationId).not.toBeNull();
  expect(current.registeredAt).toBeGreaterThan(0);
});

async function inboxFixture(verified = true) {
  const password = 'Synthetic-change-only-65';
  const email = crypto.randomUUID() + '@example.invalid';
  const { response: result, headers } = await auth.api.signUpEmail({
    returnHeaders: true,
    body: { email, password, name: 'Synthetic member' },
  });
  const owner = result.user.id;
  await db
    .update(user)
    .set({ emailVerified: verified })
    .where(eq(user.id, owner));
  const cookie = headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const browserHeaders = new Headers({
    cookie,
    host: new URL(
      process.env.BETTER_AUTH_URL ??
        process.env.NEXT_PUBLIC_APP_URL ??
        'http://localhost:3030'
    ).host,
  });
  const current = await auth.api.getSession({
    headers: browserHeaders,
    query: { disableCookieCache: true, disableRefresh: true },
  });
  if (!current || current.user.id !== owner)
    throw Error('Missing fixture browser');
  const browserId = current.session.id;
  const caller = authRouter.createCaller({
    db,
    headers: browserHeaders,
    activeOrganizationId: null,
    session: current,
  });
  const request = {
    action: 'request' as const,
    browserId,
    newEmail: crypto.randomUUID() + '@example.invalid',
    currentPassword: password,
  };
  const read = async () =>
    (await db.select().from(user).where(eq(user.id, owner)).limit(1))[0];
  const letter = async (destination: 'current' | 'new') => {
    const job = vi
      .mocked(enqueueInboxCode)
      .mock.calls.findLast(
        ([job]) => job.owner === owner && job.destination === destination
      )?.[0];
    if (!job) throw Error('Missing fixture letter');
    const data = await inboxLetter(db, job);
    const code = data?.html.match(/<strong>([0-9]{10})<\/strong>/)?.[1];
    if (!code) throw Error('Missing fixture code');
    return { job, to: data?.to, code };
  };
  const begin = async () => {
    const pending = await caller.changeEmail(request);
    if (pending.step !== 'confirm') throw Error('Missing pending inbox');
    const next = await letter('new');
    expect(next.to).toBe(request.newEmail);
    const old = verified ? await letter('current') : undefined;
    if (old) expect(old.to).toBe(email);
    return {
      action: 'confirm' as const,
      browserId,
      newEmail: request.newEmail,
      requestId: pending.requestId,
      newCode: next.code,
      currentCode: old?.code,
    };
  };
  return {
    owner,
    email,
    password,
    browserId,
    caller,
    request,
    read,
    begin,
    letter,
  };
}

it('keeps the previous address until both inboxes confirm, rejects stale codes and revokes sessions and reset links', async () => {
  const f = await inboxFixture();
  const first = await f.begin();
  const obsolete = await f.letter('new');
  const input = await f.begin();
  expect(await inboxLetter(db, obsolete.job)).toBeNull();
  await expect(f.caller.changeEmail(first)).rejects.toThrow();
  await expect(
    f.caller.changeEmail({ ...input, currentCode: undefined })
  ).rejects.toThrow();
  await expect(
    f.caller.changeEmail({ ...input, browserId: crypto.randomUUID() })
  ).rejects.toThrow();
  await expect(
    f.caller.changeEmail({
      ...input,
      newEmail: crypto.randomUUID() + '@example.invalid',
    })
  ).rejects.toThrow();
  expect((await f.read())?.email).toBe(f.email);
  const reset = crypto.randomUUID();
  await db.insert(verification).values({
    id: reset,
    identifier: 'reset-password:' + reset,
    value: f.owner,
    expiresAt: new Date(Date.now() + 60000),
  });
  await db.insert(session).values({
    id: crypto.randomUUID(),
    token: crypto.randomUUID(),
    userId: f.owner,
    expiresAt: new Date(Date.now() + 60000),
  });
  const changed = vi.fn();
  registerHook('user.emailChanged', changed, { id: 'test.email-changed' });
  const former = (await f.read())?.email;
  const results = await Promise.allSettled([
    f.caller.changeEmail(input),
    f.caller.changeEmail(input),
  ]);
  expect(changed).toHaveBeenCalledExactlyOnceWith(f.owner, former);
  expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(await f.read()).toMatchObject({
    email: input.newEmail,
    emailVerified: true,
  });
  expect(
    await db.select().from(session).where(eq(session.userId, f.owner))
  ).toHaveLength(0);
  expect(
    await db.select().from(verification).where(eq(verification.id, reset))
  ).toHaveLength(0);
  const [credential] = await db
    .select()
    .from(account)
    .where(eq(account.userId, f.owner));
  expect(credential?.accountId).toBe(f.owner);
  expect(
    publish.mock.calls.filter(
      ([, payload]) => JSON.parse(payload).userId === f.owner
    )
  ).toHaveLength(1);
  await expect(f.caller.changeEmail(input)).rejects.toThrow();
  const signed = await auth.api.signInEmail({
    body: { email: input.newEmail, password: f.password },
  });
  expect(signed.user.id).toBe(f.owner);
});

it('allows a typo correction with new inbox proof only and refuses an earlier link for the reassigned address', async () => {
  const f = await inboxFixture(false);
  const tokenFor = async (owner: string) => {
    const { enqueueTemplateEmail } = await import('@/core/lib/email');
    const url = vi
      .mocked(enqueueTemplateEmail)
      .mock.calls.findLast(
        ([to, kind, , , opts]) =>
          kind === 'verify-email' && to === f.email && opts?.accountId === owner
      )?.[2]?.verifyUrl;
    if (!url) throw Error('Missing verification link');
    const token = new URL(url).searchParams.get('token');
    if (!token) throw Error('Missing token');
    return token;
  };
  const old = await tokenFor(f.owner);
  const input = await f.begin();
  expect(input.currentCode).toBeUndefined();
  expect(
    vi
      .mocked(enqueueInboxCode)
      .mock.calls.some(
        ([job]) => job.owner === f.owner && job.destination === 'current'
      )
  ).toBe(false);
  await f.caller.changeEmail(input);
  const next = await auth.api.signUpEmail({
    body: { email: f.email, name: 'Replacement', password: f.password },
  });
  await expect(
    auth.api.verifyEmail({ query: { token: old } })
  ).rejects.toThrow();
  const [recipient] = await db
    .select()
    .from(user)
    .where(eq(user.id, next.user.id));
  expect(recipient?.emailVerified).toBe(false);
  expect(
    (
      await auth.api.verifyEmail({
        query: { token: await tokenFor(next.user.id) },
      })
    )?.status
  ).toBe(true);
});

it('persists bad password and incorrect code limits and refuses guest addresses', async () => {
  const f = await inboxFixture();
  await expect(
    f.caller.changeEmail({ ...f.request, newEmail: 'hidden@anonymous.local' })
  ).rejects.toThrow();
  for (let i = 0; i < 5; i++)
    await expect(
      f.caller.changeEmail({ ...f.request, currentPassword: 'wrong' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await expect(f.caller.changeEmail(f.request)).rejects.toMatchObject({
    code: 'TOO_MANY_REQUESTS',
  });
  const g = await inboxFixture();
  const input = await g.begin();
  const next = await g.letter('new');
  const wrong = input.newCode === '0000000000' ? '1111111111' : '0000000000';
  for (let i = 0; i < 5; i++)
    await expect(
      g.caller.changeEmail({ ...input, newCode: wrong })
    ).rejects.toThrow();
  await expect(g.caller.changeEmail(input)).rejects.toThrow();
  expect(await inboxLetter(db, next.job)).toBeNull();
  expect((await g.read())?.email).toBe(g.email);
});

it('stops queued codes and rejects confirmation after credential replacement, logout or a migration hold', async () => {
  const f = await inboxFixture();
  const input = await f.begin();
  const next = await f.letter('new');
  await db
    .update(account)
    .set({
      password: await (
        await auth.$context
      ).password.hash('Synthetic-change-only-65'),
    })
    .where(eq(account.userId, f.owner));
  expect(await inboxLetter(db, next.job)).toBeNull();
  await expect(f.caller.changeEmail(input)).rejects.toThrow();
  const fresh = await f.begin();
  const latest = await f.letter('new');
  await blockUserWrites(db, f.owner);
  expect(await inboxLetter(db, latest.job)).toBeNull();
  await expect(f.caller.changeEmail(fresh)).rejects.toThrow();
  expect((await f.read())?.email).toBe(f.email);
  const g = await inboxFixture();
  const pending = await g.begin();
  const queued = await g.letter('new');
  await db.delete(session).where(eq(session.id, g.browserId));
  expect(await inboxLetter(db, queued.job)).toBeNull();
  await expect(g.caller.changeEmail(pending)).rejects.toThrow();
});

it('expires a pending change, rejects linked accounts and never confirms a newly occupied address', async () => {
  const f = await inboxFixture();
  const pending = await f.begin();
  const queued = await f.letter('new');
  await db
    .update(verification)
    .set({ expiresAt: new Date(0) })
    .where(
      sql`identifier='inbox-change' AND position(${pending.requestId} in value)>0`
    );
  expect(await inboxLetter(db, queued.job)).toBeNull();
  await expect(f.caller.changeEmail(pending)).rejects.toThrow();
  const occupied = await f.begin();
  const taken = await f.letter('new');
  await auth.api.signUpEmail({
    body: {
      email: occupied.newEmail,
      name: 'Other account',
      password: f.password,
    },
  });
  expect(await inboxLetter(db, taken.job)).toBeNull();
  await expect(f.caller.changeEmail(occupied)).rejects.toThrow();
  await db.insert(account).values({
    id: crypto.randomUUID(),
    userId: f.owner,
    accountId: crypto.randomUUID(),
    providerId: 'synthetic',
  });
  await expect(
    f.caller.changeEmail({
      ...f.request,
      newEmail: crypto.randomUUID() + '@example.invalid',
    })
  ).rejects.toThrow();
  expect((await f.read())?.email).toBe(f.email);
});

it('rolls back the address and proof when session revocation fails and permits a deliberate retry', async () => {
  const f = await inboxFixture();
  const input = await f.begin();
  await db.execute(
    sql`CREATE FUNCTION public.synthetic_fail_inbox_logout() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic revocation failure'; END; $$`
  );
  await db.execute(
    sql`CREATE TRIGGER synthetic_fail_inbox_logout BEFORE DELETE ON session FOR EACH ROW EXECUTE FUNCTION public.synthetic_fail_inbox_logout()`
  );
  try {
    await expect(f.caller.changeEmail(input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Unable to change email',
    });
    expect((await f.read())?.email).toBe(f.email);
    expect(
      publish.mock.calls.some(
        ([, payload]) => JSON.parse(payload).userId === f.owner
      )
    ).toBe(false);
  } finally {
    await db.execute(sql`DROP TRIGGER synthetic_fail_inbox_logout ON session`);
    await db.execute(sql`DROP FUNCTION public.synthetic_fail_inbox_logout()`);
  }
  await expect(f.caller.changeEmail(input)).resolves.toEqual({ step: 'done' });
  expect((await f.read())?.email).toBe(input.newEmail);
});
