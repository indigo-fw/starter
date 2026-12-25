import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { setPaymentsDeps } from '@/core-payments/deps';
import { syncStripeCustomerAddress } from '@/core-payments/lib/stripe';
import { billingProfileRouter } from '@/core-payments/routers/billing-profile';
import { billingProfiles } from '@/core-payments/schema/billing-profile';
import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { Role } from '@/core/policy';
import { db } from '@/server/db';
import { session, user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import { resolveOrgId } from '@/server/lib/resolve-org';

vi.mock('@/core-payments/lib/stripe', () => ({
  syncStripeCustomerAddress: vi.fn(async () => {}),
}));
vi.mock('@/server/trpc', async () => {
  const { initTRPC } = await import('@trpc/server');
  const t = initTRPC.create();
  return { createTRPCRouter: t.router, protectedProcedure: t.procedure };
});

const sync = vi.mocked(syncStripeCustomerAddress);
const authorize = vi.fn(async () => {});
let stripe = false;
beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Disposable localhost database required');
});
beforeEach(() => {
  stripe = false;
  sync.mockClear();
  authorize.mockReset();
  const deps = {
    getEnabledProviderConfigs: () => [
      {
        id: 'stripe',
        name: 'Synthetic',
        description: 'Fixture',
        enabled: stripe,
        supportsRecurring: true,
      },
    ],
    getPlan: vi.fn(),
    getPlanByProviderPriceId: vi.fn(),
    getProviderPriceId: vi.fn(),
    resolveOrgId,
    broadcastEvent: vi.fn(),
    authorizeBillingProfile: authorize,
  };
  setPaymentsDeps(deps);
});
afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});
async function fixture(role = 'owner', guest = false) {
  const id = crypto.randomUUID(),
    org = crypto.randomUUID(),
    now = new Date();
  const account = {
    id,
    name: 'Synthetic',
    email: id + '@example.invalid',
    emailVerified: true,
    role: Role.USER,
    lang: null,
    banned: false,
    updatedAt: now,
    createdAt: now,
    ...nativeUserLifecycleFields(guest),
  };
  const login = {
    id: crypto.randomUUID(),
    userId: id,
    expiresAt: new Date(now.getTime() + 60000),
    token: crypto.randomUUID(),
    createdAt: now,
    updatedAt: now,
    ipAddress: null,
    userAgent: null,
    activeOrganizationId: org,
  };
  await db.insert(user).values(account);
  await db
    .insert(organization)
    .values({ id: org, name: 'Synthetic', slug: org });
  await db
    .insert(member)
    .values({ id: crypto.randomUUID(), userId: id, organizationId: org, role });
  await db.insert(session).values(login);
  const caller = (extra: { impersonatedBy?: string } = {}) =>
    billingProfileRouter.createCaller({
      db,
      headers: new Headers(),
      activeOrganizationId: org,
      session: {
        user: { ...account, createdAt: now.toISOString() },
        session: { ...login, ...extra },
      },
    });
  return { id, org, login, caller };
}
const input = {
  legalName: 'Synthetic owner',
  invoiceEmail: 'synthetic@example.invalid',
};
for (const reason of [
  'member',
  'impersonated',
  'guest',
  'revoked',
  'switched',
  'expired',
  'blocked',
  'held',
  'ambiguous',
] as const) {
  it('refuses private reads and writes for ' + reason, async () => {
    const { id, org, login, caller } = await fixture(
      reason === 'member' ? 'member' : 'owner',
      reason === 'guest'
    );
    await db
      .insert(billingProfiles)
      .values({ organizationId: org, legalName: 'Protected' });
    const api = caller(
      reason === 'impersonated' ? { impersonatedBy: crypto.randomUUID() } : {}
    );
    if (reason === 'revoked')
      await db.delete(session).where(eq(session.id, login.id));
    if (reason === 'switched')
      await db
        .update(session)
        .set({ activeOrganizationId: null })
        .where(eq(session.id, login.id));
    if (reason === 'expired')
      await db
        .update(session)
        .set({ expiresAt: new Date(1) })
        .where(eq(session.id, login.id));
    if (reason === 'blocked') await blockUserWrites(db, id);
    if (reason === 'held')
      authorize.mockRejectedValue(
        new TRPCError({ code: 'PRECONDITION_FAILED' })
      );
    if (reason === 'ambiguous')
      await db.insert(member).values({
        id: crypto.randomUUID(),
        userId: id,
        organizationId: org,
        role: 'member',
      });
    const code =
      reason === 'blocked' || reason === 'held'
        ? 'PRECONDITION_FAILED'
        : 'FORBIDDEN';
    await expect(api.get()).rejects.toMatchObject({ code });
    await expect(api.upsert(input)).rejects.toMatchObject({ code });
    const [retained] = await db
      .select()
      .from(billingProfiles)
      .where(eq(billingProfiles.organizationId, org))
      .limit(1);
    expect(retained?.legalName).toBe('Protected');
    expect(sync).not.toHaveBeenCalled();
  });
}
it('rejects client tax status changes even by the owner and preserves the verified value on ordinary edits', async () => {
  const { org, caller } = await fixture();
  await db.insert(billingProfiles).values({
    organizationId: org,
    legalName: 'Protected',
    vatId: 'SyntheticVerified',
    taxExempt: true,
  });
  const api = caller();
  for (const field of [
    { taxExempt: true },
    { taxExempt: false },
    { vatId: 'SyntheticClaim' },
  ]) {
    const request = { ...input, ...field };
    await expect(api.upsert(request)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  }
  await api.upsert(input);
  expect(await api.get()).toMatchObject({
    ...input,
    vatId: 'SyntheticVerified',
    taxExempt: true,
  });
  expect(sync).not.toHaveBeenCalled();
});
it('serializes competing first saves by an admin without leaking to disabled providers', async () => {
  const { org, caller } = await fixture('admin');
  const api = caller();
  await Promise.all([api.upsert(input), api.upsert(input)]);
  expect(await api.get()).toMatchObject({
    ...input,
    organizationId: org,
    taxExempt: false,
  });
  expect(authorize).toHaveBeenCalledTimes(3);
  expect(sync).not.toHaveBeenCalled();
  stripe = true;
  await api.upsert({ ...input, city: 'Berlin' });
  expect(sync).toHaveBeenCalledTimes(1);
  expect(sync).toHaveBeenCalledWith(
    org,
    expect.objectContaining({ city: 'Berlin' })
  );
});
