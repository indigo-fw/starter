import { MODULE_DATABASE_MIGRATIONS } from '../../database/manifest';
import {
  anonymizeUser,
  exportUserData,
  readPendingErasures,
} from '../analytics/gdpr';
import {
  blockUserWrites,
  withUserErasureWrite,
} from '../analytics/user-write-fence';
import { prepareModuleDatabaseMigrations } from '../module/database-plan';
import { eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { Role } from '@/core/policy';
import type { DrizzleDB } from '@/server/db';
import * as schema from '@/server/db/schema';
import { account, session, user } from '@/server/db/schema/auth';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const effects = vi.hoisted(() => ({
  recent: vi.fn(),
  scrub: vi.fn(),
  mail: vi.fn(),
  invalidate: vi.fn(),
}));
vi.mock('@/core/lib/module/module-hooks', () => ({
  runHook: vi.fn(),
  runGuard: effects.scrub,
}));
vi.mock('@/core/lib/auth/session-policy', () => ({
  requireRecentSession: effects.recent,
}));
vi.mock('@/core/lib/email/queue', () => ({
  enqueueTemplateEmail: effects.mail,
}));
vi.mock('@/core/lib/auth/session-invalidation', () => ({
  invalidateUserSessions: effects.invalidate,
  isSessionInvalidated: () => false,
}));
vi.mock('@/core/lib/infra/audit', () => ({ logAudit: vi.fn() }));
let client: ReturnType<typeof postgres>, database: DrizzleDB;
const ids: string[] = [];
beforeAll(() => {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('Test DB required');
  const url = new URL(raw);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable DB required');
  client = postgres(raw, { max: 6 });
  database = drizzle(client, { schema });
});
beforeEach(() => {
  effects.recent.mockReset().mockResolvedValue(undefined);
  effects.scrub.mockReset().mockResolvedValue(undefined);
  effects.mail.mockReset().mockResolvedValue(undefined);
  effects.invalidate.mockClear();
});
afterAll(async () => {
  await database.delete(user).where(inArray(user.id, ids));
  await database
    .delete(userWriteFences)
    .where(inArray(userWriteFences.userId, ids));
  await client.end();
});
async function fixture() {
  const id = crypto.randomUUID();
  ids.push(id);
  await database
    .insert(user)
    .values({ id, name: 'Synthetic fence owner', email: id + '@example.test' });
  return id;
}
function barrier() {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
it('blocks direct profile/session/credential writes and keeps another account independent', async () => {
  const id = await fixture(),
    other = await fixture();
  await blockUserWrites(database, id);
  await expect(
    database.update(user).set({ name: 'Late profile' }).where(eq(user.id, id))
  ).rejects.toThrow();
  await expect(
    database.insert(session).values({
      id: crypto.randomUUID(),
      userId: id,
      token: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60000),
    })
  ).rejects.toThrow();
  await expect(
    database.insert(account).values({
      id: crypto.randomUUID(),
      accountId: id,
      userId: id,
      providerId: 'credential',
    })
  ).rejects.toThrow();
  await expect(
    database
      .update(user)
      .set({ name: 'Independent owner' })
      .where(eq(user.id, other))
  ).resolves.toBeDefined();
});
it.each(['full', 'pseudonymize'] as const)(
  'exports the owner preferences and clears them after successful %s erasure',
  async (mode) => {
    const id = await fixture();
    const other = await fixture();
    const preferences = {
      emailChannels: { reward_email: false },
      layout: ['compact'],
    };
    const separate = { emailChannels: { digest: false } };
    expect((await exportUserData(database, id)).preferences).toEqual({});
    await database.insert(schema.cmsUserPreferences).values([
      { userId: id, data: preferences },
      { userId: other, data: separate },
    ]);
    expect((await exportUserData(database, id)).preferences).toEqual(
      preferences
    );
    effects.scrub.mockRejectedValueOnce(new Error('Synthetic pending scrub'));
    await expect(anonymizeUser(database, id, undefined, mode)).rejects.toThrow(
      'Synthetic pending scrub'
    );
    expect((await exportUserData(database, id)).preferences).toEqual(
      preferences
    );
    await anonymizeUser(database, id, undefined, mode);
    expect((await exportUserData(database, id)).preferences).toEqual({});
    expect((await exportUserData(database, other)).preferences).toEqual(
      separate
    );
    await expect(
      database
        .insert(schema.cmsUserPreferences)
        .values({ userId: id, data: preferences })
    ).rejects.toThrow();
  }
);
it('keeps the fence timestamp stable on repeated requests', async () => {
  const id = await fixture();
  await blockUserWrites(database, id);
  const [before] = await database
    .select()
    .from(userWriteFences)
    .where(eq(userWriteFences.userId, id))
    .limit(1);
  await blockUserWrites(database, id);
  const [after] = await database
    .select()
    .from(userWriteFences)
    .where(eq(userWriteFences.userId, id))
    .limit(1);
  expect(after?.blockedAt).toEqual(before?.blockedAt);
});
it('allows only a scoped erasure write and never leaks that scope after commit or rollback', async () => {
  const id = await fixture(),
    other = await fixture();
  await blockUserWrites(database, id);
  await blockUserWrites(database, other);
  await withUserErasureWrite(database, id, (tx) =>
    tx.update(user).set({ name: 'Erased placeholder' }).where(eq(user.id, id))
  );
  await expect(
    database.update(user).set({ name: 'Late profile' }).where(eq(user.id, id))
  ).rejects.toThrow();
  await expect(
    withUserErasureWrite(database, id, (tx) =>
      tx.update(user).set({ name: 'Wrong owner' }).where(eq(user.id, other))
    )
  ).rejects.toThrow();
  await expect(
    database.update(user).set({ name: 'After rollback' }).where(eq(user.id, id))
  ).rejects.toThrow();
  await expect(
    withUserErasureWrite(database, await fixture(), async () => {})
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});
it('waits for an already-writing transaction before committing the erasure fence', async () => {
  const id = await fixture(),
    entered = barrier(),
    finish = barrier();
  const writer = database.transaction(async (tx) => {
    await tx
      .update(user)
      .set({ name: 'Before erasure' })
      .where(eq(user.id, id));
    entered.release();
    await finish.promise;
  });
  await entered.promise;
  const label = 'synthetic-fence-' + crypto.randomUUID();
  const blocker = postgres(process.env.DATABASE_URL ?? '', {
    max: 1,
    connection: { application_name: label },
  });
  const blockerDb = drizzle(blocker, { schema });
  const blocking = blockUserWrites(blockerDb, id);
  try {
    await vi.waitFor(
      async () => {
        const [activity] =
          await client`select wait_event_type from pg_stat_activity where application_name=${label} limit 1`;
        expect(activity?.wait_event_type).toBe('Lock');
      },
      { timeout: 3000, interval: 10 }
    );
  } finally {
    finish.release();
    await writer;
    await blocking;
    await blocker.end();
  }
  const [row] = await database
    .select()
    .from(user)
    .where(eq(user.id, id))
    .limit(1);
  expect(row?.name).toBe('Before erasure');
  await expect(
    database.update(user).set({ name: 'After erasure' }).where(eq(user.id, id))
  ).rejects.toThrow();
});
it('rejects a stale repeatable-read writer rather than overlooking a newer fence', async () => {
  const id = await fixture(),
    snapshot = barrier(),
    finish = barrier();
  const writer = database.transaction(
    async (tx) => {
      await tx.select().from(user).where(eq(user.id, id)).limit(1);
      snapshot.release();
      await finish.promise;
      await tx
        .update(user)
        .set({ name: 'Stale snapshot' })
        .where(eq(user.id, id));
    },
    { isolationLevel: 'repeatable read' }
  );
  const outcome = writer.then(
    () => null,
    (error: unknown) => error
  );
  await snapshot.promise;
  try {
    await blockUserWrites(database, id);
  } finally {
    finish.release();
  }
  expect(await outcome).toBeInstanceOf(Error);
  const [row] = await database
    .select()
    .from(user)
    .where(eq(user.id, id))
    .limit(1);
  expect(row?.name).toBe('Synthetic fence owner');
});
it('commits write exclusion and session revocation even when module cleanup fails', async () => {
  const id = await fixture();
  await database.insert(session).values({
    id: crypto.randomUUID(),
    userId: id,
    token: crypto.randomUUID(),
    expiresAt: new Date(Date.now() + 60000),
  });
  await database.insert(account).values({
    id: crypto.randomUUID(),
    accountId: id,
    userId: id,
    providerId: 'credential',
  });
  await database
    .update(user)
    .set({
      country: 'SK',
      state: 'Synthetic region',
      timezone: 'Europe/Bratislava',
      preferredCurrency: 'EUR',
      lang: 'en',
    })
    .where(eq(user.id, id));
  const oauthClient = crypto.randomUUID();
  await database.insert(schema.oauthApplication).values({
    id: crypto.randomUUID(),
    userId: id,
    clientId: oauthClient,
    redirectUrls: 'https://example.test/callback',
    name: 'Synthetic OAuth fixture',
    type: 'web',
  });
  await database.insert(schema.oauthAccessToken).values({
    id: crypto.randomUUID(),
    clientId: oauthClient,
    userId: id,
    accessToken: crypto.randomUUID(),
    refreshToken: crypto.randomUUID(),
    scopes: 'synthetic',
    accessTokenExpiresAt: new Date(Date.now() + 60000),
    refreshTokenExpiresAt: new Date(Date.now() + 60000),
  });
  await database.insert(schema.oauthConsent).values({
    id: crypto.randomUUID(),
    clientId: oauthClient,
    userId: id,
    scopes: 'synthetic',
    consentGiven: true,
  });
  effects.scrub.mockRejectedValueOnce(new Error('Synthetic pending cleanup'));
  await expect(anonymizeUser(database, id)).rejects.toThrow(
    'Synthetic pending cleanup'
  );
  const [subject] = await database
    .select()
    .from(user)
    .where(eq(user.id, id))
    .limit(1);
  expect(subject).toMatchObject({
    banned: true,
    banReason: 'Account erasure pending',
    name: 'Synthetic fence owner',
  });
  expect(
    await database.select().from(session).where(eq(session.userId, id)).limit(1)
  ).toHaveLength(0);
  expect(
    await database.select().from(account).where(eq(account.userId, id)).limit(1)
  ).toHaveLength(1);
  await expect(
    database.update(user).set({ name: 'Late request' }).where(eq(user.id, id))
  ).rejects.toThrow();
  expect(
    await database
      .select()
      .from(schema.oauthAccessToken)
      .where(eq(schema.oauthAccessToken.userId, id))
      .limit(1)
  ).toHaveLength(0);
  expect(
    await database
      .select()
      .from(schema.oauthConsent)
      .where(eq(schema.oauthConsent.userId, id))
      .limit(1)
  ).toHaveLength(0);
  expect(effects.mail).not.toHaveBeenCalled();
  expect(effects.invalidate).toHaveBeenCalledWith(id);
  await anonymizeUser(database, id);
  expect(effects.mail).toHaveBeenCalledTimes(1);
  expect(
    await database.select().from(account).where(eq(account.userId, id)).limit(1)
  ).toHaveLength(0);
  const [erased] = await database
    .select()
    .from(user)
    .where(eq(user.id, id))
    .limit(1);
  expect(erased?.email).toBe('deleted-' + id + '@gdpr.invalid');
  expect(erased).toMatchObject({
    country: null,
    state: null,
    timezone: null,
    preferredCurrency: null,
    lang: null,
  });
  await expect(
    database.update(user).set({ name: 'Resurrection' }).where(eq(user.id, id))
  ).rejects.toThrow();
});

it('rolls back a refused browser confirmation before committing the write fence or starting erasure', async () => {
  const id = await fixture();
  const readFence = () =>
    database
      .select()
      .from(userWriteFences)
      .where(eq(userWriteFences.userId, id));
  const before = await readFence();
  expect(before.every((row) => row.blockedAt === null)).toBe(true);
  const check = vi.fn(async () => {
    throw new Error('Expired browser');
  });
  await expect(
    anonymizeUser(database, id, undefined, 'full', check)
  ).rejects.toThrow('Expired browser');
  expect(check).toHaveBeenCalledOnce();
  expect(await readFence()).toEqual(before);
  expect(effects.scrub).not.toHaveBeenCalled();
  expect(effects.invalidate).not.toHaveBeenCalled();
  expect(effects.mail).not.toHaveBeenCalled();
  expect(
    await database
      .update(user)
      .set({ name: 'Still active' })
      .where(eq(user.id, id))
      .returning({ id: user.id })
  ).toEqual([{ id }]);
});

it('rechecks the staff login, permission and recent proof on each erasure attempt including a retry', async () => {
  const id = await fixture(),
    actor = await fixture();
  const browser = {
    id: crypto.randomUUID(),
    token: crypto.randomUUID(),
    userId: actor,
    resume: false,
  };
  const attempt = () => anonymizeUser(database, id, actor, 'full', browser);
  const retry = () =>
    anonymizeUser(database, id, actor, 'full', { ...browser, resume: true });
  const state = async () =>
    database
      .select({ blocked: userWriteFences.blockedAt })
      .from(userWriteFences)
      .where(eq(userWriteFences.userId, id));
  const before = await state();
  await database
    .insert(session)
    .values({ ...browser, expiresAt: new Date(Date.now() + 60_000) });
  await expect(attempt()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await database
    .update(user)
    .set({ role: Role.ADMIN })
    .where(eq(user.id, actor));
  await expect(anonymizeUser(database, id, actor)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  await expect(
    anonymizeUser(database, id, actor, 'full', { ...browser, token: 'stale' })
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  await expect(retry()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  const held = await fixture();
  await blockUserWrites(database, held);
  for (const mode of ['full', 'pseudonymize'] as const) {
    await expect(
      anonymizeUser(database, held, actor, mode, { ...browser, resume: true })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(
      anonymizeUser(database, held, undefined, mode)
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  }
  effects.recent.mockRejectedValueOnce(new Error('Proof expired'));
  await expect(attempt()).rejects.toThrow('Proof expired');
  expect(effects.recent).toHaveBeenLastCalledWith(
    actor,
    browser.id,
    expect.anything()
  );
  expect(await state()).toEqual(before);
  expect(effects.scrub).not.toHaveBeenCalled();
  effects.scrub.mockRejectedValueOnce(new Error('Pending module'));
  await expect(attempt()).rejects.toThrow('Pending module');
  await expect(
    anonymizeUser(database, id, actor, 'pseudonymize', {
      ...browser,
      resume: true,
    })
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await expect(
    anonymizeUser(database, id, undefined, 'full', async () => {})
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  const pending = await readPendingErasures(database, browser);
  expect(pending).toEqual({
    items: [{ id, mode: 'full', requestedAt: expect.any(Date) }],
    next: null,
  });
  expect(await readPendingErasures(database, browser, id)).toEqual({
    items: [],
    next: null,
  });
  const fence = await state();
  expect(fence[0]?.blocked).toBeInstanceOf(Date);
  await expect(attempt()).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  await database.delete(session).where(eq(session.id, browser.id));
  await expect(retry()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  await expect(readPendingErasures(database, browser)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  expect(effects.scrub).toHaveBeenCalledOnce();
  expect(await state()).toEqual(fence);
  expect(effects.mail).not.toHaveBeenCalled();
  const fresh = {
    ...browser,
    resume: true,
    id: crypto.randomUUID(),
    token: crypto.randomUUID(),
  };
  await database
    .insert(session)
    .values({ ...fresh, expiresAt: new Date(Date.now() + 60_000) });
  await anonymizeUser(database, id, actor, 'full', fresh);
  expect(effects.mail).toHaveBeenCalledOnce();
  expect(await state()).toEqual(fence);
  expect(await readPendingErasures(database, fresh)).toEqual({
    items: [],
    next: null,
  });
  await database.delete(session).where(eq(session.id, fresh.id));
});

it('does not finalize or notify twice when a second cleanup finishes first', async () => {
  const id = await fixture(),
    entered = barrier(),
    finish = barrier();
  effects.scrub.mockImplementationOnce(async () => {
    entered.release();
    await finish.promise;
  });
  const first = anonymizeUser(database, id);
  try {
    await Promise.race([
      entered.promise,
      first.then(() => {
        throw Error('Missing preparation');
      }),
    ]);
    await anonymizeUser(database, id);
    expect(effects.mail).toHaveBeenCalledOnce();
  } finally {
    finish.release();
  }
  await expect(first).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(effects.mail).toHaveBeenCalledOnce();
  const [record] = await database
    .select({ email: user.email, banReason: user.banReason })
    .from(user)
    .where(eq(user.id, id))
    .limit(1);
  expect(record).toEqual({
    email: 'deleted-' + id + '@gdpr.invalid',
    banReason: 'GDPR deletion',
  });
});

it('pages exactly twenty pending requests without a duplicate, even if the last item is completed between reads', async () => {
  const actor = await fixture();
  await database
    .update(user)
    .set({ role: Role.ADMIN })
    .where(eq(user.id, actor));
  const browser = {
    id: crypto.randomUUID(),
    userId: actor,
    token: crypto.randomUUID(),
    resume: false,
  };
  await database.insert(session).values({
    id: browser.id,
    userId: actor,
    token: browser.token,
    expiresAt: new Date(Date.now() + 60_000),
  });
  const subjects = Array.from({ length: 21 }, () => crypto.randomUUID()).sort();
  ids.push(...subjects);
  await database.insert(user).values(
    subjects.map((id) => ({
      id,
      name: 'Synthetic',
      email: id + '@example.test',
    }))
  );
  const seed = async (id: string) =>
    blockUserWrites(database, id, {
      mode: 'pseudonymize',
      mayResume: false,
      authorize: async () => {},
    });
  try {
    for (const id of subjects.slice(0, 20)) await seed(id);
    const exact = await readPendingErasures(database, browser);
    expect(exact.items.map((row) => row.id)).toEqual(subjects.slice(0, 20));
    expect(exact.next).toBeNull();
    const last = subjects.at(-1);
    if (!last) throw Error('Missing fixture');
    await seed(last);
    const first = await readPendingErasures(database, browser);
    expect(first.items).toEqual(exact.items);
    expect(first.next).toBe(subjects[19]);
    if (!first.next) throw Error('Missing cursor');
    await anonymizeUser(database, first.next, actor, 'pseudonymize', {
      ...browser,
      resume: true,
    });
    const second = await readPendingErasures(database, browser, first.next);
    expect(second).toEqual({
      items: [
        { id: last, mode: 'pseudonymize', requestedAt: expect.any(Date) },
      ],
      next: null,
    });
    expect((await readPendingErasures(database, browser)).next).toBeNull();
    await database
      .update(user)
      .set({ role: Role.USER })
      .where(eq(user.id, actor));
    await expect(readPendingErasures(database, browser)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  } finally {
    await database.delete(session).where(eq(session.id, browser.id));
    await database.delete(user).where(inArray(user.id, subjects));
    await database
      .delete(userWriteFences)
      .where(inArray(userWriteFences.userId, subjects));
  }
});

it.each([true, false])(
  'revokes owned clients, reset proofs and invitations without taking an unverified mailbox (verified=%s)',
  async (verified) => {
    const id = await fixture(),
      other = await fixture(),
      org = crypto.randomUUID();
    await database
      .update(user)
      .set({ emailVerified: verified })
      .where(eq(user.id, id));
    await database
      .insert(schema.organization)
      .values({ id: org, name: 'Synthetic', slug: org });
    const clientFor = (userId: string | null) => ({
      id: crypto.randomUUID(),
      clientId: crypto.randomUUID(),
      userId,
      name: 'Synthetic',
      type: 'web',
      redirectUrls: 'https://example.test/return',
    });
    const owned = clientFor(id),
      independent = clientFor(other),
      system = clientFor(null);
    const invite = (inviterId: string, email: string) => ({
      id: crypto.randomUUID(),
      organizationId: org,
      inviterId,
      email,
      expiresAt: new Date(Date.now() + 60000),
    });
    const sent = invite(id, 'recipient@example.test'),
      received = invite(other, id + '@example.test'),
      unrelated = invite(other, 'friend@example.test');
    const proof = (value: string, prefix = 'reset-password:') => ({
      id: crypto.randomUUID(),
      identifier: prefix + crypto.randomUUID(),
      value,
      expiresAt: new Date(Date.now() + 60000),
    });
    const reset = proof(id),
      foreign = proof(other),
      different = proof(id, 'other:');
    const applications = [owned, independent, system].map((row) => row.id);
    const proofs = [reset, foreign, different].map((row) => row.id);
    try {
      await database
        .insert(schema.oauthApplication)
        .values([owned, independent, system]);
      await database
        .insert(schema.invitation)
        .values([sent, received, unrelated]);
      await database
        .insert(schema.verification)
        .values([reset, foreign, different]);
      effects.scrub.mockRejectedValueOnce(
        new Error('Synthetic cleanup paused')
      );
      await expect(anonymizeUser(database, id)).rejects.toThrow(
        'Synthetic cleanup paused'
      );
      const clients = await database
        .select({ id: schema.oauthApplication.id })
        .from(schema.oauthApplication)
        .where(inArray(schema.oauthApplication.id, applications))
        .limit(4);
      expect(clients.map((r) => r.id).sort()).toEqual(
        [independent.id, system.id].sort()
      );
      const invites = await database
        .select({ id: schema.invitation.id })
        .from(schema.invitation)
        .where(eq(schema.invitation.organizationId, org))
        .limit(4);
      expect(invites.map((r) => r.id).sort()).toEqual(
        (verified ? [unrelated.id] : [unrelated.id, received.id]).sort()
      );
      const kept = await database
        .select({ id: schema.verification.id })
        .from(schema.verification)
        .where(inArray(schema.verification.id, proofs))
        .limit(4);
      expect(kept.map((r) => r.id).sort()).toEqual(
        [foreign.id, different.id].sort()
      );
      await expect(
        database.insert(schema.oauthApplication).values(owned)
      ).rejects.toThrow();
      await expect(
        database
          .update(schema.oauthApplication)
          .set({ userId: id })
          .where(eq(schema.oauthApplication.id, independent.id))
      ).rejects.toThrow();
      await expect(
        database.insert(schema.invitation).values(sent)
      ).rejects.toThrow();
      await expect(
        database.insert(schema.verification).values(reset)
      ).rejects.toThrow();
      await anonymizeUser(database, id);
      expect(effects.mail).toHaveBeenCalledTimes(1);
    } finally {
      await database
        .delete(schema.verification)
        .where(inArray(schema.verification.id, proofs));
      await database
        .delete(schema.oauthApplication)
        .where(inArray(schema.oauthApplication.id, applications));
      await database
        .delete(schema.organization)
        .where(eq(schema.organization.id, org));
    }
  }
);

function accountGuards() {
  const plan = prepareModuleDatabaseMigrations(process.cwd(), [
    { id: 'core', requires: [], migrations: MODULE_DATABASE_MIGRATIONS },
  ]);
  const migration = plan.migrations.find(
    (entry) => entry.id === '0004_account_revocations'
  );
  if (!migration) throw new Error('Missing account guards');
  return migration.statements;
}

it('installs missing account guards on an ORM-only schema and adopts matching guards on replay', async () => {
  const statements = accountGuards();
  const rollback = new Error('rollback synthetic DDL');
  await expect(
    client.begin(async (tx) => {
      await tx.unsafe(
        `DROP TRIGGER indigo_user_write_fence ON public.invitation`
      );
      await tx.unsafe(
        `DROP TRIGGER indigo_user_write_fence ON public.oauth_application`
      );
      await tx.unsafe(
        `DROP TRIGGER indigo_reset_owner_fence ON public.verification`
      );
      await tx.unsafe(`DROP FUNCTION public.indigo_guard_reset_owner()`);
      for (const statement of statements) await tx.unsafe(statement);
      const guards = () =>
        tx.unsafe<
          { oid: number; tgenabled: string }[]
        >(`SELECT oid, tgenabled FROM pg_trigger WHERE
      (tgname='indigo_user_write_fence' AND tgrelid IN ('public.invitation'::regclass,'public.oauth_application'::regclass)) OR
      (tgname='indigo_reset_owner_fence' AND tgrelid='public.verification'::regclass) ORDER BY oid`);
      const initial = await guards();
      expect(initial).toHaveLength(3);
      expect(initial.every((row) => row.tgenabled === 'O')).toBe(true);
      for (const statement of statements) await tx.unsafe(statement);
      expect(Array.from(await guards())).toEqual(Array.from(initial));
      throw rollback;
    })
  ).rejects.toBe(rollback);
});

it.each(['disabled', 'foreign trigger', 'foreign function'])(
  'refuses a %s instead of silently adopting it',
  async (defect) => {
    const statements = accountGuards();
    await expect(
      client.begin(async (tx) => {
        if (defect === 'disabled') {
          await tx.unsafe(
            `ALTER TABLE public.oauth_application DISABLE TRIGGER indigo_user_write_fence`
          );
        } else if (defect === 'foreign trigger') {
          await tx.unsafe(
            `DROP TRIGGER indigo_user_write_fence ON public.invitation`
          );
          await tx.unsafe(`CREATE TRIGGER indigo_user_write_fence BEFORE INSERT ON public.invitation
          FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_owned_write('inviter_id','','','content')`);
        } else {
          await tx.unsafe(
            `ALTER FUNCTION public.indigo_guard_reset_owner() SET search_path = public`
          );
        }
        for (const statement of statements) await tx.unsafe(statement);
        throw new Error('Guard drift was accepted');
      })
    ).rejects.toThrow(
      defect === 'foreign function'
        ? /Conflicting account guard function/
        : /Conflicting or disabled account guard/
    );
  }
);
