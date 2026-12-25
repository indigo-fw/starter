import { count, eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { billingProfiles } from '@/core-payments/schema/billing-profile';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { runGuard } from '@/core/lib/module/module-hooks';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member } from '@/server/db/schema/organization';
import { organization } from '@/server/db/schema/organization';

const organizations: string[] = [];
beforeAll(() => {
  const address = new URL(process.env.DATABASE_URL ?? '');
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(address.hostname);
  expect(address.pathname).toMatch(/^\/indigo_test_[a-z0-9_]+$/);
});
afterEach(async () => {
  const { clearHooks } = await import('@/core/lib/module/module-hooks');
  clearHooks('org.created');
  clearHooks('user.guestConverted');
  clearHooks('user.export');
  clearHooks('user.anonymize');
  if (organizations.length)
    await db
      .delete(organization)
      .where(inArray(organization.id, organizations.splice(0)));
});
afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});

async function fixture() {
  const id = crypto.randomUUID();
  organizations.push(id);
  const account = {
    id,
    name: 'Synthetic billing account',
    slug: 'synthetic-' + id,
    createdAt: new Date(),
  };
  await db.insert(organization).values(account);
  return id;
}

it('creates an actual billing profile when another module graph emits organization creation', async () => {
  const organizationId = await fixture();
  const { registerBillingProfileLifecycle } =
    await import('../lib/billing-profile-lifecycle');
  registerBillingProfileLifecycle();
  vi.resetModules();
  const { runHook } = await import('@/core/lib/module/module-hooks');
  await runHook('org.created', organizationId, 'Synthetic personal customer');
  const rows = await db
    .select({
      organizationId: billingProfiles.organizationId,
      legalName: billingProfiles.legalName,
    })
    .from(billingProfiles)
    .where(eq(billingProfiles.organizationId, organizationId))
    .limit(2);
  expect(rows).toEqual([
    { organizationId, legalName: 'Synthetic personal customer' },
  ]);
});

it('reloading and replaying the initializer never replaces an existing billing identity', async () => {
  const organizationId = await fixture();
  const retainedIdentity = {
    organizationId,
    legalName: 'Synthetic retained invoice identity',
    invoiceEmail: 'synthetic-invoice@example.invalid',
  };
  await db.insert(billingProfiles).values(retainedIdentity);
  const { registerBillingProfileLifecycle } =
    await import('../lib/billing-profile-lifecycle');
  registerBillingProfileLifecycle();
  vi.resetModules();
  const next = await import('../lib/billing-profile-lifecycle');
  next.registerBillingProfileLifecycle();
  const { runHook } = await import('@/core/lib/module/module-hooks');
  await Promise.all([
    runHook('org.created', organizationId, 'Synthetic replay'),
    runHook('org.created', organizationId, 'Synthetic changed name'),
  ]);
  const [row] = await db
    .select({
      legalName: billingProfiles.legalName,
      invoiceEmail: billingProfiles.invoiceEmail,
    })
    .from(billingProfiles)
    .where(eq(billingProfiles.organizationId, organizationId))
    .limit(1);
  expect(row).toEqual({
    legalName: 'Synthetic retained invoice identity',
    invoiceEmail: 'synthetic-invoice@example.invalid',
  });
  const [total] = await db
    .select({ count: count() })
    .from(billingProfiles)
    .where(eq(billingProfiles.organizationId, organizationId))
    .limit(1);
  expect(total?.count).toBe(1);
});

it('prepares only the exact converted guest billing profile on the caller transaction, including rollback and replay', async () => {
  const organizationId = await fixture(),
    other = await fixture(),
    userId = crypto.randomUUID();
  const lifecycle = nativeUserLifecycleFields(false);
  if (!lifecycle.registrationId) throw Error('Missing fixture registration');
  const scope = {
    userId,
    organizationId,
    registrationId: lifecycle.registrationId,
  };
  await db.insert(user).values({
    id: userId,
    email: userId + '@example.invalid',
    name: 'Synthetic owner',
    ...lifecycle,
  });
  const { registerBillingProfileLifecycle } =
    await import('../lib/billing-profile-lifecycle');
  const release = registerBillingProfileLifecycle();
  const profiles = () =>
    db
      .select({ name: billingProfiles.legalName })
      .from(billingProfiles)
      .where(eq(billingProfiles.organizationId, organizationId))
      .limit(2);
  try {
    await db.insert(member).values({
      id: crypto.randomUUID(),
      userId,
      organizationId,
      role: 'owner',
    });
    for (const invalid of [
      { ...scope, organizationId: other },
      { ...scope, registrationId: crypto.randomUUID() },
    ]) {
      await expect(
        db.transaction((tx) => runGuard('user.guestConverted', tx, invalid))
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(
      db.transaction(async (tx) => {
        await runGuard('user.guestConverted', tx, scope);
        expect(
          await tx
            .select({ name: billingProfiles.legalName })
            .from(billingProfiles)
            .where(eq(billingProfiles.organizationId, organizationId))
            .limit(1)
        ).toEqual([{ name: 'Synthetic owner' }]);
        throw Error('Rollback guest');
      })
    ).rejects.toThrow('Rollback guest');
    expect(await profiles()).toHaveLength(0);
    await db.transaction((tx) => runGuard('user.guestConverted', tx, scope));
    await db
      .update(user)
      .set({ name: 'Other name' })
      .where(eq(user.id, userId));
    await db.transaction((tx) => runGuard('user.guestConverted', tx, scope));
    expect(await profiles()).toEqual([{ name: 'Synthetic owner' }]);
  } finally {
    release();
    await db.delete(member).where(eq(member.userId, userId));
    await db.delete(user).where(eq(user.id, userId));
  }
});
