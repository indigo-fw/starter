import {
  buildUnsubscribe,
  getMutedChannels,
  setChannelEnabled,
} from '../channels';
import {
  accountDeliveryAllowed,
  currentUnsubscribeLink,
  deliveryRevision,
} from '../delivery';
import { signJWT } from 'better-auth/crypto';
import { eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { withScope } from '@/core/lib/infra/scope';
import { getUserPrefs, patchUserPrefs } from '@/core/lib/preferences';
import { setRegisteredSites } from '@/core/lib/site/registry';
import type { DrizzleDB } from '@/server/db';
import * as schema from '@/server/db/schema';
import { user, verification } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

vi.mock('../deps', () => ({ getEmailDeps: () => ({}) }));
const runtime = vi.hoisted(() => ({ db: undefined as DrizzleDB | undefined }));
vi.mock('@/server/db', () => ({
  get db() {
    return database();
  },
}));

let client: ReturnType<typeof postgres> | undefined;
const users: string[] = [];

function database() {
  if (!runtime.db) throw Error('Disposable email test database required');
  return runtime.db;
}

beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL ?? 'about:blank');
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Disposable email test database required');
  client = postgres(url.href, { max: 6 });
  runtime.db = drizzle(client, { schema });
});

afterAll(async () => {
  try {
    if (users.length) {
      await database().delete(user).where(inArray(user.id, users));
      await database()
        .delete(userWriteFences)
        .where(inArray(userWriteFences.userId, users));
    }
  } finally {
    await client?.end();
  }
});

async function fixture() {
  const id = crypto.randomUUID();
  await database()
    .insert(user)
    .values({
      id,
      name: 'Synthetic email preferences',
      email: id + '@example.test',
    });
  users.push(id);
  return id;
}

it.each([false, true])(
  'preserves concurrent channel changes and other keys (existing row: %s)',
  async (existing) => {
    const id = await fixture();
    if (existing)
      await patchUserPrefs(id, {
        panel: { columns: ['one'] },
        emailChannels: { previous: false, untouched: true },
      });
    const channels = Array.from(
      { length: 12 },
      (_, index) => `fixture-${index}`
    );
    await Promise.all(
      channels.map((channel) => setChannelEnabled(id, channel, false))
    );
    expect((await getMutedChannels(id)).sort()).toEqual(
      [...channels, ...(existing ? ['previous'] : [])].sort()
    );
    await setChannelEnabled(id, 'fixture-0', true);
    const saved = await getUserPrefs<Record<string, unknown>>(id, {});
    expect(Object.keys(saved.emailChannelRevisions as object).sort()).toEqual(
      channels.sort()
    );
    expect(saved.emailChannels).toMatchObject({
      'fixture-0': true,
      'fixture-1': false,
    });
    if (existing) {
      expect(saved.panel).toEqual({ columns: ['one'] });
      expect(saved.emailChannels).toMatchObject({
        previous: false,
        untouched: true,
      });
    }
  }
);

it('preserves simultaneous dashboard preferences and email opt-outs', async () => {
  const id = await fixture();
  await Promise.all([
    setChannelEnabled(id, 'reward_email', false),
    ...Array.from({ length: 10 }, (_, index) =>
      patchUserPrefs(id, { ['layout' + index]: index }, database())
    ),
  ]);
  const saved = await getUserPrefs<Record<string, unknown>>(id, {});
  expect(saved.emailChannels).toEqual({ reward_email: false });
  for (let index = 0; index < 10; index++)
    expect(saved['layout' + index]).toBe(index);
});

it('repairs a malformed nested value while preserving other preferences', async () => {
  const id = await fixture();
  await patchUserPrefs(id, {
    panel: { enabled: true },
    emailChannels: ['malformed'],
  });
  await setChannelEnabled(id, 'marketing', false);
  expect(await getUserPrefs(id, {})).toEqual({
    panel: { enabled: true },
    emailChannels: { marketing: false },
    emailChannelRevisions: { marketing: expect.any(String) },
  });
});

it('reads and writes within the caller transaction and rolls back the change', async () => {
  const id = await fixture();
  const aborted = Error('Synthetic transaction rollback');
  await expect(
    database().transaction(async (tx) => {
      await setChannelEnabled(id, 'marketing', false, tx);
      expect(await getMutedChannels(id, tx)).toEqual(['marketing']);
      throw aborted;
    })
  ).rejects.toBe(aborted);
  expect(await getMutedChannels(id)).toEqual([]);
});

it('requires a single verified owner and rechecks subscription, erasure, address and ban at delivery', async () => {
  const id = await fixture(),
    to = id + '@example.test',
    check = () => deliveryRevision(id, 'digest', to);
  const db = database();
  expect(await check()).toBeNull();
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, id));
  const revision = await check();
  expect(revision).toMatch(/^[a-f0-9]{64}$/);
  expect(await deliveryRevision(id, 'digest', 'other@example.test')).toBeNull();
  expect(
    await deliveryRevision(id, 'digest', to + ',a@example.test')
  ).toBeNull();
  await setChannelEnabled(id, 'digest', false);
  expect(await check()).toBeNull();
  await patchUserPrefs(id, { emailChannels: { digest: 'malformed' } });
  expect(await check()).toBeNull();
  await setChannelEnabled(id, 'digest', true);
  const resumed = await check();
  expect(resumed).toMatch(/^[a-f0-9]{64}$/);
  expect(resumed).not.toBe(revision);
  await setChannelEnabled(id, 'other', false);
  expect(await check()).toBe(resumed);
  await db.update(user).set({ banned: true }).where(eq(user.id, id));
  expect(await check()).toBeNull();
  await db
    .update(user)
    .set({ banned: false, email: 'other' + to })
    .where(eq(user.id, id));
  expect(await check()).toBeNull();
  await db.update(user).set({ email: to }).where(eq(user.id, id));
  expect(await check()).toBe(resumed);
  await patchUserPrefs(id, { emailChannelRevisions: { digest: 'malformed' } });
  expect(await check()).toBeNull();
  await setChannelEnabled(id, 'digest', true);
  expect(await check()).toMatch(/^[a-f0-9]{64}$/);
  await blockUserWrites(db, id);
  expect(await check()).toBeNull();
});

it('rechecks owner and proof for reset links, account notices and verification regardless of subscription', async () => {
  const db = database(),
    id = await fixture(),
    to = id + '@example.test',
    secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw Error('Missing fixture secret');
  const token = crypto.randomUUID(),
    identifier = 'reset-password:' + token;
  const origin = new URL(
    process.env.BETTER_AUTH_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? ''
  ).origin;
  const reset = () =>
    accountDeliveryAllowed(id, to, 'password-reset', {
      resetUrl:
        origin +
        '/api/auth/reset-password/' +
        token +
        '?callbackURL=%2Freset-password',
    });
  const verify = async (email: string, seconds = 60) =>
    accountDeliveryAllowed(id, to, 'verify-email', {
      verifyUrl:
        origin +
        '/api/auth/verify-email?token=' +
        (await signJWT({ email, ownerId: id }, secret, seconds)),
    });
  await setChannelEnabled(id, 'marketing', false);
  expect(await verify(to)).toBe(true);
  for (const ownerId of [undefined, crypto.randomUUID()]) {
    const token = await signJWT({ email: to, ownerId }, secret, 60);
    expect(
      await accountDeliveryAllowed(id, to, 'verify-email', {
        verifyUrl: origin + '/api/auth/verify-email?token=' + token,
      })
    ).toBe(false);
  }
  expect(await verify('other@example.test')).toBe(false);
  expect(await verify(to, -60)).toBe(false);
  expect(await accountDeliveryAllowed(id, to)).toBe(false);
  expect(await reset()).toBe(false);
  await db.insert(verification).values({
    id: token,
    value: id,
    identifier,
    expiresAt: new Date(Date.now() + 60000),
  });
  try {
    expect(await reset()).toBe(true);
    await db.update(user).set({ emailVerified: true }).where(eq(user.id, id));
    expect(await verify(to)).toBe(false);
    expect(await accountDeliveryAllowed(id, to)).toBe(true);
    await db
      .update(user)
      .set({ email: 'changed' + to })
      .where(eq(user.id, id));
    expect(await reset()).toBe(false);
    expect(await accountDeliveryAllowed(id, to)).toBe(false);
    await db.update(user).set({ email: to }).where(eq(user.id, id));
    await db.delete(verification).where(eq(verification.id, token));
    await db.insert(verification).values({
      id: token,
      value: id,
      identifier,
      expiresAt: new Date(Date.now() - 60000),
    });
    expect(await reset()).toBe(false);
    await db
      .update(verification)
      .set({ expiresAt: new Date(Date.now() + 60000) })
      .where(eq(verification.id, token));
    expect(await reset()).toBe(true);
    await blockUserWrites(db, id);
    expect(await reset()).toBe(false);
    expect(await accountDeliveryAllowed(id, to)).toBe(false);
  } finally {
    await db.delete(verification).where(eq(verification.id, token));
  }
});

it('binds account links and callbacks to the sending site for each delivery attempt', async () => {
  const id = await fixture(),
    to = id + '@example.test';
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw Error('Missing fixture secret');
  const token = await signJWT({ email: to, ownerId: id }, secret, 120);
  const proof = crypto.randomUUID();
  await database()
    .insert(verification)
    .values({
      id: proof,
      identifier: 'reset-password:' + proof,
      value: id,
      expiresAt: new Date(Date.now() + 120000),
    });
  const primary = 'https://one.example.test',
    alias = 'https://alias.example.test',
    other = 'https://two.example.test';
  const check = (
    scope: string | null,
    base: string,
    callback = '/',
    suffix = ''
  ) =>
    withScope(scope, () => {
      const redirect = 'callbackURL=' + encodeURIComponent(callback) + suffix;
      return Promise.all([
        accountDeliveryAllowed(id, to, 'verify-email', {
          verifyUrl:
            base + '/api/auth/verify-email?token=' + token + '&' + redirect,
        }),
        accountDeliveryAllowed(id, to, 'password-reset', {
          resetUrl: base + '/api/auth/reset-password/' + proof + '?' + redirect,
        }),
      ]);
    });
  try {
    setRegisteredSites([
      { id: 'one', name: 'First', origins: [primary, alias] },
      { id: 'two', name: 'Second', origins: [other] },
    ]);
    const yes = [true, true],
      no = [false, false];
    expect(await check('one', primary, '/de/chat?topic=1')).toEqual(yes);
    expect(await check('one', alias, alias + '/account')).toEqual(yes);
    expect(await check('two', other)).toEqual(yes);
    expect(await check('two', primary)).toEqual(no);
    expect(await check(null, primary)).toEqual(no);
    expect(await check('retired', primary)).toEqual(no);
    for (const base of [
      'http://one.example.test',
      primary + ':8443',
      'https://sender@one.example.test',
      primary + '/other',
      'https://unknown.example.test',
    ]) {
      expect(await check('one', base)).toEqual(no);
    }
    for (const redirect of [
      other + '/return',
      '//two.example.test',
      '/\\two.example.test',
      'javascript:void(0)',
      'https://sender@one.example.test/account',
    ]) {
      expect(await check('one', primary, redirect)).toEqual(no);
    }
    for (const suffix of [
      '&callbackURL=%2F',
      '&token=unexpected',
      '&next=%2F',
      '#fragment',
    ]) {
      expect(await check('one', primary, '/', suffix)).toEqual(no);
    }
    setRegisteredSites([]);
    vi.stubEnv('BETTER_AUTH_URL', primary);
    expect(await check(null, primary)).toEqual(yes);
    expect(await check(null, other)).toEqual(no);
    expect(await check('retired', primary)).toEqual(no);
  } finally {
    vi.unstubAllEnvs();
    setRegisteredSites(null);
    await database().delete(verification).where(eq(verification.id, proof));
  }
});

it('withholds a queued owner message after a demotion or transfer', async () => {
  const id = await fixture(),
    to = id + '@example.test',
    orgId = crypto.randomUUID();
  const db = database();
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, id));
  await db.insert(organization).values({
    id: orgId,
    name: 'Email job',
    slug: orgId,
    createdAt: new Date(),
  });
  try {
    const origin = 'https://owner.example.test';
    const other = 'https://other.example.test';
    const alias = 'https://old.example.test';
    setRegisteredSites([]);
    vi.stubEnv('BETTER_AUTH_URL', origin);
    const canSend = (org: string) =>
      accountDeliveryAllowed(
        id,
        to,
        'trial-ending',
        { pricingUrl: origin + '/pricing' },
        org
      );
    await db.insert(member).values({
      id: crypto.randomUUID(),
      userId: id,
      organizationId: orgId,
      role: 'owner',
      createdAt: new Date(),
    });
    expect(await canSend(orgId)).toBe(true);
    expect(await canSend(crypto.randomUUID())).toBe(false);
    for (const [template, field, path] of [
      ['subscription-expiring', 'billingUrl', '/account/billing'],
      ['subscription-expired', 'billingUrl', '/account/billing'],
      ['subscription-canceled', 'billingUrl', '/account/billing'],
      ['trial-ending', 'pricingUrl', '/pricing'],
    ] as const) {
      const check = (scope: string | null, href?: string) =>
        withScope(scope, () =>
          accountDeliveryAllowed(
            id,
            to,
            template,
            href ? { [field]: href } : {},
            orgId
          )
        );
      setRegisteredSites([]);
      expect(await check(null, origin + path)).toBe(true);
      expect(await check(null, other + path)).toBe(false);
      expect(await check('retired', origin + path)).toBe(false);
      setRegisteredSites([
        { id: 'first', name: 'First', origins: [origin, alias] },
        { id: 'other', name: 'Second', origins: [other] },
      ]);
      expect(await check('first', origin + path)).toBe(true);
      expect(await check('first', alias + path)).toBe(true);
      expect(await check('first')).toBe(false);
      expect(await check('other', origin + path)).toBe(false);
      expect(await check(null, origin + path)).toBe(false);
      for (const invalid of [
        origin + '/chat',
        origin + path + '?next=/chat',
        origin + path + '#private',
        origin + '/other/..' + path,
        origin + path + '?',
        origin + path + '\n',
        origin + path + '"',
        other + path,
      ]) {
        expect(await check('first', invalid)).toBe(false);
      }
      setRegisteredSites([{ id: 'first', name: 'First', origins: [origin] }]);
      expect(await check('first', alias + path)).toBe(false);
      expect(await check('other', other + path)).toBe(false);
    }
    setRegisteredSites([]);
    await db
      .update(member)
      .set({ role: 'member' })
      .where(eq(member.organizationId, orgId));
    expect(await canSend(orgId)).toBe(false);
    await db.delete(member).where(eq(member.organizationId, orgId));
    expect(await canSend(orgId)).toBe(false);
  } finally {
    setRegisteredSites(null);
    vi.unstubAllEnvs();
    await db.delete(organization).where(eq(organization.id, orgId));
  }
});

it('keeps a generated link on its registered site, including on retry', async () => {
  const uid = await fixture(),
    channel = 'newsletter';
  const site = {
    id: 'one',
    name: 'First',
    origins: ['https://one.example.test'],
  };
  const second = {
    id: 'two',
    name: 'Second',
    origins: ['https://two.example.test'],
  };
  try {
    setRegisteredSites([site, second]);
    const { url, headers } = await withScope('one', () =>
      buildUnsubscribe(uid, channel)
    );
    const retry = (scope: string | null) =>
      withScope(scope, () => currentUnsubscribeLink(uid, channel, headers));
    expect(retry('one')).toBe(url);
    expect(retry('two')).toBeNull();
    expect(retry(null)).toBeNull();
    setRegisteredSites([second]);
    expect(retry('one')).toBeNull();
  } finally {
    setRegisteredSites(null);
  }
});
