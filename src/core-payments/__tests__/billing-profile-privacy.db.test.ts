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

import { setPaymentsDeps } from '@/core-payments/deps';
import { registerBillingProfileLifecycle } from '@/core-payments/lib/billing-profile-lifecycle';
import { billingProfiles } from '@/core-payments/schema/billing-profile';
import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { runGuard } from '@/core/lib/module/module-hooks';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';

const authorize = vi.fn(async () => {});
let release: () => void;
beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(url.hostname);
  expect(url.pathname).toMatch(/^\/indigo_test_[a-z0-9_]+$/);
});
beforeEach(() => {
  authorize.mockReset();
  setPaymentsDeps({
    getEnabledProviderConfigs: () => [],
    getPlan: vi.fn(),
    getPlanByProviderPriceId: vi.fn(),
    getProviderPriceId: vi.fn(),
    resolveOrgId: vi.fn(),
    broadcastEvent: vi.fn(),
    authorizeBillingProfile: authorize,
  });
  const old = registerBillingProfileLifecycle();
  release = registerBillingProfileLifecycle();
  old();
});
afterEach(() => release());
afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});

async function account() {
  const id = crypto.randomUUID();
  const life = nativeUserLifecycleFields(false);
  if (!life.registrationId) throw Error('Missing fixture registration');
  await db.insert(user).values({
    id,
    email: id + '@example.invalid',
    name: 'Private name',
    ...life,
  });
  return { userId: id, registrationId: life.registrationId };
}
async function fixture() {
  const owner = await account(),
    organizationId = crypto.randomUUID(),
    memberId = crypto.randomUUID();
  await db
    .insert(organization)
    .values({ id: organizationId, slug: organizationId, name: 'Personal' });
  await db.insert(member).values({
    id: memberId,
    organizationId,
    userId: owner.userId,
    role: 'owner',
  });
  const scope = { ...owner, organizationId };
  return {
    ...scope,
    memberId,
    seed: () =>
      runGuard('org.created', organizationId, 'Private name', {
        personalOwnerId: owner.userId,
      }),
    convert: () =>
      db.transaction((tx) => runGuard('user.guestConverted', tx, scope)),
    rows: () =>
      db
        .select()
        .from(billingProfiles)
        .where(eq(billingProfiles.organizationId, organizationId))
        .limit(2),
    edit: () =>
      db
        .update(billingProfiles)
        .set(details)
        .where(eq(billingProfiles.organizationId, organizationId)),
  };
}
const details = {
  legalName: 'Personal customer',
  address1: 'Sample street',
  address2: 'Floor 2',
  postalCode: '01111',
  city: 'Synthetic',
  country: 'SK',
  state: 'Example',
  invoiceEmail: 'personal@example.invalid',
  phone: '+123456789',
  defaultCurrency: 'USD',
};
async function download(id: string) {
  const bundle: Record<string, unknown> = {};
  await runGuard('user.export', id, bundle);
  return bundle.personalBillingProfile;
}
async function erase(id: string) {
  await blockUserWrites(db, id);
  await runGuard('user.anonymize', id);
}
it.each(['seed', 'convert'] as const)(
  'exports and erases only the exact %s profile, across event replay and retries',
  async (kind) => {
    const a = await fixture(),
      b = await fixture();
    await a[kind]();
    await b.seed();
    await a.edit();
    await a[kind]();
    const profile = await download(a.userId);
    expect(profile).toMatchObject({
      ...details,
      organizationId: a.organizationId,
    });
    expect(Object.keys(Object(profile)).sort()).toEqual(
      [
        ...Object.keys(details),
        'organizationId',
        'createdAt',
        'updatedAt',
      ].sort()
    );
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(authorize).toHaveBeenCalledWith(expect.anything(), {
      userId: a.userId,
      organizationId: a.organizationId,
    });
    await expect(runGuard('user.anonymize', a.userId)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(await a.rows()).toHaveLength(1);
    await erase(a.userId);
    await runGuard('user.anonymize', a.userId);
    await expect(a[kind]()).rejects.toThrow();
    expect(await a.rows()).toHaveLength(0);
    expect(await b.rows()).toHaveLength(1);
    expect(await download(b.userId)).toMatchObject({
      legalName: 'Private name',
    });
  }
);
it('does not export through a project hold, or silently treat an interrupted scrub as successful', async () => {
  const a = await fixture();
  await a.seed();
  authorize.mockRejectedValueOnce(Error('Hold'));
  await expect(download(a.userId)).rejects.toThrow('Hold');
  expect(await a.rows()).toHaveLength(1);
  await blockUserWrites(db, a.userId);
  await expect(download(a.userId)).rejects.toThrow();
  await erase(a.userId);
  expect(await a.rows()).toHaveLength(0);
});
it.each([
  'unmarked',
  'shared',
  'transferred',
  'replaced',
  'company',
  'vat',
  'exempt',
  'changed owner role',
  'other organization',
] as const)(
  'keeps %s billing data out of individual downloads and erasure',
  async (reason) => {
    const a = await fixture(),
      b = await fixture();
    const org = a.organizationId,
      who = eq(member.id, a.memberId);
    if (reason === 'unmarked')
      await runGuard('org.created', org, 'Private name');
    await a.seed();
    await a.edit();
    if (reason === 'shared') {
      const id = crypto.randomUUID();
      await db
        .insert(member)
        .values({ id, organizationId: org, userId: b.userId, role: 'admin' });
      await db.delete(member).where(eq(member.id, id));
    }
    if (reason === 'transferred') {
      await db.update(member).set({ userId: b.userId }).where(who);
      expect(await download(b.userId)).toBeNull();
      await db.update(member).set({ userId: a.userId }).where(who);
    }
    if (reason === 'other organization') {
      await db
        .update(member)
        .set({ organizationId: b.organizationId })
        .where(who);
      await db.update(member).set({ organizationId: org }).where(who);
    }
    if (reason === 'replaced') {
      await db.delete(member).where(who);
      await db.insert(member).values({
        id: a.memberId,
        organizationId: org,
        userId: a.userId,
        role: 'owner',
      });
    }
    if (reason === 'changed owner role') {
      await db.update(member).set({ role: 'admin' }).where(who);
      await db.update(member).set({ role: 'owner' }).where(who);
    }
    if (reason === 'company' || reason === 'vat' || reason === 'exempt') {
      await db
        .update(billingProfiles)
        .set(
          reason === 'company'
            ? { companyRegistrationId: 'Example' }
            : reason === 'vat'
              ? { vatId: 'Example' }
              : { taxExempt: true }
        )
        .where(eq(billingProfiles.organizationId, org));
      await db
        .update(billingProfiles)
        .set({ companyRegistrationId: null, vatId: null, taxExempt: false })
        .where(eq(billingProfiles.organizationId, org));
    }
    await a.seed();
    await a.convert();
    expect(await download(a.userId)).toBeNull();
    await erase(a.userId);
    expect(await a.rows()).toMatchObject([details]);
  }
);
it('rejects a foreign owner before insertion and preserves owner evidence on a rolled-back membership change', async () => {
  const a = await fixture(),
    b = await fixture();
  await expect(
    runGuard('org.created', a.organizationId, 'Other', {
      personalOwnerId: b.userId,
    })
  ).rejects.toThrow();
  expect(await a.rows()).toHaveLength(0);
  await a.seed();
  await expect(
    db.transaction(async (tx) => {
      await tx.execute(sql`DELETE FROM member WHERE id=${a.memberId}`);
      throw Error('Undo transfer');
    })
  ).rejects.toThrow('Undo transfer');
  expect(await download(a.userId)).toMatchObject({ legalName: 'Private name' });
});
