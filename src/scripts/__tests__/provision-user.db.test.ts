import { createAdmin } from '../create-admin';
import { changeLocalAccount, provisionCredentialUser } from '../provision-user';
import { seedUsersAndOrgs } from '../seed/users-orgs';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import {
  nativeUserLifecycleFields,
  readUserLifecycle,
} from '@/core/lib/auth/user-lifecycle';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import type { DrizzleDB } from '@/server/db';
import * as schema from '@/server/db/schema';
import {
  account,
  oauthAccessToken,
  session,
  user,
  verification,
} from '@/server/db/schema/auth';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const syntheticHash = vi.hoisted(() =>
  vi.fn(async (_value: string) => 'synthetic-hash-only')
);
vi.mock('@/lib/password', () => ({
  hashPassword: syntheticHash,
}));
vi.mock('../seed/helpers', () => ({ log: vi.fn() }));
let client: ReturnType<typeof createPostgresClient>,
  admin: ReturnType<typeof createPostgresClient>,
  database: DrizzleDB;
const fixtureSchema =
  'synthetic_provisioning_' + crypto.randomUUID().replaceAll('-', '');
beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local database required');
  if (!/^synthetic_provisioning_[a-f0-9]{32}$/.test(fixtureSchema))
    throw new Error('Invalid fixture schema');
  admin = createPostgresClient(url.toString(), { max: 1, onnotice: () => {} });
  await admin.unsafe('CREATE SCHEMA "' + fixtureSchema + '"');
  for (const table of [
    'user',
    'account',
    'session',
    'verification',
    'oauth_access_token',
    'cms_user_write_fences',
    'organization',
    'member',
    'cms_audit_log',
  ])
    await admin.unsafe(
      'CREATE TABLE "' +
        fixtureSchema +
        '"."' +
        table +
        '" (LIKE public."' +
        table +
        '" INCLUDING ALL)'
    );
  await admin.unsafe(
    'ALTER TABLE "' +
      fixtureSchema +
      '".account ADD FOREIGN KEY(user_id) REFERENCES "' +
      fixtureSchema +
      '"."user"(id)'
  );
  await admin.unsafe(
    'ALTER TABLE "' +
      fixtureSchema +
      '".member ADD FOREIGN KEY(user_id) REFERENCES "' +
      fixtureSchema +
      '"."user"(id)'
  );
  await admin.unsafe(
    'ALTER TABLE "' +
      fixtureSchema +
      '".member ADD FOREIGN KEY(organization_id) REFERENCES "' +
      fixtureSchema +
      '".organization(id)'
  );
  await admin.unsafe(
    'CREATE TRIGGER indigo_user_lifecycle_guard BEFORE INSERT OR UPDATE ON "' +
      fixtureSchema +
      '"."user" FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_user_lifecycle()'
  );
  client = createPostgresClient(url.toString(), {
    max: 2,
    onnotice: () => {},
    connection: { search_path: fixtureSchema + ',public' },
  });
  database = drizzle(client, { schema });
});
afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (admin) {
    try {
      await admin.unsafe(
        'DROP SCHEMA IF EXISTS "' + fixtureSchema + '" CASCADE'
      );
    } finally {
      await admin.end({ timeout: 5 });
    }
  }
});
const fields = () => {
  const id = crypto.randomUUID();
  return {
    id,
    name: 'Synthetic provisioned account',
    email: id + '@example.invalid',
    emailVerified: true,
  };
};

it('creates installer/demo credentials and current lifecycle together, preserving replay and historical unknowns', async () => {
  const [initial] = await database.execute<{ total: number }>(
    sql`SELECT count(*)::int AS total FROM "user"`
  );
  expect(initial?.total).toBe(0);
  const started = Date.now(),
    admin = { ...fields(), role: 'superadmin' };
  await provisionCredentialUser(database, admin, 'synthetic-admin-hash');
  const seeded = await seedUsersAndOrgs(database, admin.id);
  const passwords = syntheticHash.mock.calls.map(([value]) => value);
  expect(passwords).toHaveLength(20);
  expect(new Set(passwords).size).toBe(20);
  expect(
    passwords.every(
      (password) => typeof password === 'string' && password.length >= 24
    )
  ).toBe(true);
  const addresses = await database
    .select({ email: user.email })
    .from(user)
    .limit(21);
  expect(
    addresses.filter(
      ({ email }) => email !== admin.email && email.endsWith('@example.invalid')
    )
  ).toHaveLength(20);
  expect(seeded.userIds).toHaveLength(20);
  expect(seeded.orgIds).toHaveLength(12);
  for (const id of [admin.id, ...seeded.userIds]) {
    const lifecycle = await database.transaction((tx) =>
      readUserLifecycle(tx, id)
    );
    expect(lifecycle).toMatchObject({ origin: 'native', anonymous: false });
    expect(lifecycle.registeredAt).toBeGreaterThanOrEqual(started);
    expect(lifecycle.registeredAt).toBeLessThanOrEqual(Date.now());
    const credentials = await database
      .select()
      .from(account)
      .where(eq(account.userId, id))
      .limit(2);
    expect(credentials).toHaveLength(1);
    expect(credentials[0]).toMatchObject({
      accountId: id,
      providerId: 'credential',
      password:
        id === admin.id ? 'synthetic-admin-hash' : 'synthetic-hash-only',
    });
  }
  const old = { ...fields(), createdAt: new Date('2000-01-01T00:00:00Z') };
  await database.insert(user).values(old);
  const before = await database.select().from(user).limit(30);
  const replay = await seedUsersAndOrgs(database, admin.id);
  expect(new Set(replay.userIds)).toEqual(new Set([...seeded.userIds, old.id]));
  expect(new Set(replay.orgIds)).toEqual(new Set(seeded.orgIds));
  expect(await database.select().from(user).limit(30)).toEqual(before);
  await expect(
    database.transaction((tx) => readUserLifecycle(tx, old.id))
  ).rejects.toThrow('reconciliation');
});
it('rolls back a new user and registration event if credential persistence fails', async () => {
  const input = fields();
  await database.execute(
    sql`CREATE FUNCTION public.synthetic_fail_provisioned_credential() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic provisioning failure'; END; $$`
  );
  await database.execute(
    sql`CREATE TRIGGER synthetic_fail_provisioned_credential BEFORE INSERT ON account FOR EACH ROW EXECUTE FUNCTION public.synthetic_fail_provisioned_credential()`
  );
  try {
    await expect(
      provisionCredentialUser(database, input, 'synthetic-hash')
    ).rejects.toThrow();
    expect(
      await database.select().from(user).where(eq(user.id, input.id)).limit(1)
    ).toEqual([]);
    expect(
      await database
        .select()
        .from(account)
        .where(eq(account.userId, input.id))
        .limit(1)
    ).toEqual([]);
  } finally {
    await database.execute(
      sql`DROP TRIGGER synthetic_fail_provisioned_credential ON account`
    );
    await database.execute(
      sql`DROP FUNCTION public.synthetic_fail_provisioned_credential()`
    );
  }
});
it('refuses a duplicate email without replacing credentials or its original registration event', async () => {
  const input = fields();
  await provisionCredentialUser(database, input, 'original-synthetic-hash');
  const before = await database.transaction((tx) =>
    readUserLifecycle(tx, input.id)
  );
  const duplicate = { ...input, id: crypto.randomUUID() };
  await expect(
    provisionCredentialUser(database, duplicate, 'replacement-synthetic-hash')
  ).rejects.toThrow();
  expect(
    await database.transaction((tx) => readUserLifecycle(tx, input.id))
  ).toEqual(before);
  const rows = await database
    .select()
    .from(account)
    .where(eq(account.userId, input.id))
    .limit(2);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.password).toBe('original-synthetic-hash');
  expect(
    await database.select().from(user).where(eq(user.id, duplicate.id)).limit(1)
  ).toEqual([]);
});

async function maintenanceFixture() {
  const subject = fields();
  await provisionCredentialUser(database, subject, 'initial');
  const expiresAt = new Date(Date.now() + 60_000);
  await database.insert(session).values({
    id: crypto.randomUUID(),
    userId: subject.id,
    token: crypto.randomUUID(),
    expiresAt,
  });
  await database.insert(oauthAccessToken).values({
    id: crypto.randomUUID(),
    clientId: crypto.randomUUID(),
    userId: subject.id,
    accessToken: crypto.randomUUID(),
    refreshToken: crypto.randomUUID(),
    accessTokenExpiresAt: expiresAt,
    refreshTokenExpiresAt: expiresAt,
    scopes: 'test',
  });
  for (const prefix of ['reset-password:', 'other:'])
    await database.insert(verification).values({
      id: crypto.randomUUID(),
      identifier: prefix + crypto.randomUUID(),
      value: subject.id,
      expiresAt,
    });
  return subject;
}

async function state(id: string) {
  const [record] = await database
    .select({ role: user.role })
    .from(user)
    .where(eq(user.id, id))
    .limit(1);
  const credentials = await database
    .select({ password: account.password })
    .from(account)
    .where(eq(account.userId, id))
    .limit(2);
  const logins = await database
    .select()
    .from(session)
    .where(eq(session.userId, id))
    .limit(2);
  const tokens = await database
    .select()
    .from(oauthAccessToken)
    .where(eq(oauthAccessToken.userId, id))
    .limit(2);
  const links = await database
    .select({ identifier: verification.identifier })
    .from(verification)
    .where(eq(verification.value, id))
    .limit(3);
  return {
    role: record?.role,
    credentials,
    logins,
    tokens,
    links: links.map((v) => v.identifier.split(':')[0]).sort(),
  };
}

it.each(['password', 'promote'] as const)(
  'retires old access on %s and preserves unrelated evidence',
  async (kind) => {
    const subject = await maintenanceFixture(),
      other = await maintenanceFixture();
    const before = await state(other.id);
    await changeLocalAccount(
      database,
      subject,
      kind === 'promote' ? { kind } : { kind, hash: 'changed' }
    );
    expect(await state(subject.id)).toEqual({
      role: kind === 'promote' ? 'superadmin' : 'user',
      credentials: [{ password: kind === 'promote' ? 'initial' : 'changed' }],
      logins: [],
      tokens: [],
      links: ['other'],
    });
    expect(await state(other.id)).toEqual(before);
  }
);

it.each([
  'renamed',
  'banned',
  'held',
  'unverified',
  'ambiguous',
  'unknown',
  'imported',
  'guest',
] as const)(
  'refuses %s maintenance without revoking other access',
  async (scenario) => {
    const subject = await maintenanceFixture();
    if (scenario === 'renamed') subject.email = fields().email;
    if (scenario === 'held')
      await database
        .insert(userWriteFences)
        .values({ userId: subject.id, blockedAt: new Date() });
    if (scenario === 'banned' || scenario === 'unverified')
      await database
        .update(user)
        .set(
          scenario === 'banned' ? { banned: true } : { emailVerified: false }
        )
        .where(eq(user.id, subject.id));
    if (scenario === 'ambiguous')
      await database.insert(account).values({
        id: crypto.randomUUID(),
        accountId: crypto.randomUUID(),
        userId: subject.id,
        providerId: 'credential',
        password: 'incorrect',
      });
    if (
      scenario === 'unknown' ||
      scenario === 'imported' ||
      scenario === 'guest'
    ) {
      const next = fields();
      await database.insert(user).values({
        ...next,
        ...(scenario === 'guest'
          ? nativeUserLifecycleFields(true)
          : scenario === 'imported'
            ? { identityOrigin: 'imported', isAnonymous: false }
            : {}),
      });
      Object.assign(subject, next);
    }
    const before = await state(subject.id);
    await expect(
      changeLocalAccount(database, subject, {
        kind: 'password',
        hash: 'changed',
      })
    ).rejects.toThrow();
    await expect(
      changeLocalAccount(database, subject, { kind: 'promote' })
    ).rejects.toThrow();
    expect(await state(subject.id)).toEqual(before);
  }
);

it('rolls back the password and session cleanup together if proof revocation fails', async () => {
  const subject = await maintenanceFixture();
  const before = await state(subject.id);
  await database.execute(
    sql`CREATE FUNCTION refuse_reset_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic rollback'; END $$`
  );
  await database.execute(
    sql`CREATE TRIGGER refuse_cleanup BEFORE DELETE ON verification FOR EACH ROW EXECUTE FUNCTION refuse_reset_cleanup()`
  );
  try {
    await expect(
      changeLocalAccount(database, subject, {
        kind: 'password',
        hash: 'changed',
      })
    ).rejects.toThrow();
    expect(await state(subject.id)).toEqual(before);
  } finally {
    await database.execute(sql`DROP TRIGGER refuse_cleanup ON verification`);
    await database.execute(sql`DROP FUNCTION refuse_reset_cleanup()`);
  }
});

it('honors MFA review holds and retires grants without removing the enrolled factor', async () => {
  // The earlier tests use tables without module triggers. Exercise the
  // installed triggers on the same disposable database when present.
  const real = drizzle(admin, { schema });
  const [module] = await real.execute<{ installed: boolean }>(
    sql`SELECT to_regclass('public.indigo_mfa_import') IS NOT NULL AS installed`
  );
  if (!module?.installed) {
    const { existsSync } = await import('node:fs');
    expect(existsSync('src/core-mfa/module.config.ts')).toBe(false);
    return;
  }
  const subject = fields();
  const id = subject.id,
    sid = crypto.randomUUID();
  await provisionCredentialUser(real, subject, 'initial');
  try {
    await real.execute(
      sql`INSERT INTO public.indigo_mfa_import(user_id,disposition) VALUES(${id},'hold')`
    );
    for (const action of [
      { kind: 'password', hash: 'changed' },
      { kind: 'promote' },
    ] as const)
      await expect(changeLocalAccount(real, subject, action)).rejects.toThrow(
        'review'
      );
    const [credential] = await real
      .select()
      .from(account)
      .where(eq(account.userId, id))
      .limit(1);
    expect(credential?.password).toBe('initial');
    await real.execute(
      sql`UPDATE public.indigo_mfa_import SET disposition='clear' WHERE user_id=${id}`
    );
    await real.insert(session).values({
      id: sid,
      userId: id,
      token: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    await real.execute(
      sql`INSERT INTO public.indigo_mfa_factor(user_id,secret,last_step) VALUES(${id},'fixture',123)`
    );
    await real.execute(
      sql`INSERT INTO public.indigo_mfa_device(user_id,digest,expires_at) VALUES(${id},'fixture',now()+interval '1 day')`
    );
    await real.execute(
      sql`INSERT INTO public.indigo_mfa_grant(user_id,session_id,purpose) VALUES(${id},${sid},'verified')`
    );
    await changeLocalAccount(real, subject, {
      kind: 'password',
      hash: 'changed',
    });
    const [result] = await real.execute(sql`SELECT
      (SELECT count(*)::int FROM public.indigo_mfa_factor WHERE user_id=${id}) AS factors,
      (SELECT count(*)::int FROM public.indigo_mfa_device WHERE user_id=${id}) AS devices,
      (SELECT count(*)::int FROM public.indigo_mfa_grant WHERE user_id=${id}) AS grants,
      (SELECT count(*)::int FROM public.session WHERE user_id=${id}) AS sessions`);
    expect(result).toMatchObject({
      factors: 1,
      devices: 0,
      grants: 0,
      sessions: 0,
    });
  } finally {
    await real.delete(user).where(eq(user.id, id));
    await real.delete(userWriteFences).where(eq(userWriteFences.userId, id));
  }
});

it('creates a superadmin for a server without mail and never touches an existing account', async () => {
  const email = `Operator.${crypto.randomUUID()}@Example.invalid`;
  const password = vi.fn(async () => 'synthetic long password');
  const id = await createAdmin(database, { email, name: 'Owner' }, password);
  const [created] = await database.select().from(user).where(eq(user.id, id));
  expect(created).toMatchObject({
    email: email.toLowerCase(),
    name: 'Owner',
    role: 'superadmin',
    emailVerified: true,
    identityOrigin: 'native',
  });
  expect(
    await database.select().from(account).where(eq(account.userId, id))
  ).toMatchObject([
    { providerId: 'credential', password: 'synthetic-hash-only' },
  ]);
  expect(
    await database.execute(
      sql`SELECT action FROM cms_audit_log WHERE user_id=${id}`
    )
  ).toMatchObject([{ action: 'operator.superadmin' }]);

  // Also a member whose address was stored in another letter case.
  const member = {
    ...fields(),
    email: `Member.${crypto.randomUUID()}@x.invalid`,
  };
  await database.insert(user).values(member);
  password.mockClear();
  for (const taken of [email, member.email.toLowerCase()])
    await expect(
      createAdmin(database, { email: taken }, password)
    ).rejects.toThrow();
  expect(password).not.toHaveBeenCalled();
  expect(
    (await database.select().from(user).where(eq(user.id, member.id)))[0]?.role
  ).not.toBe('superadmin');

  const weak = `${crypto.randomUUID()}@example.invalid`;
  await expect(
    createAdmin(database, { email: weak }, async () => 'short')
  ).rejects.toThrow('password');
  expect(
    await database.select().from(user).where(eq(user.email, weak))
  ).toHaveLength(0);
});
