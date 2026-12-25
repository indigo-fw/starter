import { billingNoticeCurrent } from '../lib/billing-email';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterEach, expect, it, vi } from 'vitest';

import {
  checkExpiredSubscriptions,
  checkExpiringSubscriptions,
  checkGracePeriods,
  checkLongOverdueSubscriptions,
} from '@/core-subscriptions/lib/dunning';
import { saasSubscriptions } from '@/core-subscriptions/schema/subscriptions';
import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { db } from '@/server/db';
import { cmsAuditLog } from '@/server/db/schema/audit';
import { user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

vi.mock('@/core/lib/infra/audit', () => ({ logAudit: vi.fn() }));
const notify = vi.hoisted(() => vi.fn());
const mail = vi.hoisted(() =>
  vi.fn(
    async (
      _email: string,
      _template: string,
      _vars: Record<string, string>,
      _options: { ownerRevision: string }
    ) => {}
  )
);
vi.mock('@/lib/app-url-runtime', () => ({
  getServerAppUrl: () => 'https://billing.example.test',
}));
vi.mock('@/core-subscriptions/deps', () => ({
  getSubscriptionsDeps: () => ({
    getPlan: () => ({ name: 'Test' }),
    sendOrgNotification: notify,
    enqueueTemplateEmail: mail,
  }),
}));

const orgs: string[] = [];
const ids: string[] = [];
afterEach(async () => {
  if (ids.length)
    await db
      .delete(cmsAuditLog)
      .where(
        and(
          eq(cmsAuditLog.action, 'dunning.expiring'),
          inArray(cmsAuditLog.entityId, ids.splice(0))
        )
      );
  if (orgs.length)
    await db
      .delete(organization)
      .where(inArray(organization.id, orgs.splice(0)));
  notify.mockClear();
  mail.mockClear();
});
async function fixture(providerId = 'manual', cancelAtPeriodEnd = false) {
  const orgId = crypto.randomUUID(),
    id = crypto.randomUUID();
  orgs.push(orgId);
  ids.push(id);
  await db
    .insert(organization)
    .values({ id: orgId, name: 'Synthetic reminders', slug: orgId });
  await db.insert(saasSubscriptions).values({
    id,
    organizationId: orgId,
    providerId,
    providerCustomerId: orgId,
    planId: 'pro',
    currentPeriodEnd: new Date(Date.now() + 3600000),
    status: 'active',
    cancelAtPeriodEnd,
  });
  return { id, orgId };
}

it('claims each paid end only once across competing jobs, and leaves automated renewals alone', async () => {
  const saved = await fixture(),
    stripe = await fixture('stripe', true);
  await fixture('stripe');
  await fixture('local-test');
  await Promise.all([
    checkExpiringSubscriptions(),
    checkExpiringSubscriptions(),
  ]);
  expect(notify).toHaveBeenCalledTimes(2);
  for (const item of [saved, stripe])
    expect(notify).toHaveBeenCalledWith(
      item.orgId,
      expect.objectContaining({ actionUrl: '/account/billing' })
    );
  await checkExpiringSubscriptions();
  expect(notify).toHaveBeenCalledTimes(2);
  await db
    .update(saasSubscriptions)
    .set({ currentPeriodEnd: new Date(Date.now() + 7200000) })
    .where(eq(saasSubscriptions.id, saved.id));
  await checkExpiringSubscriptions();
  expect(notify).toHaveBeenCalledTimes(3);
  expect(notify).toHaveBeenLastCalledWith(
    saved.orgId,
    expect.objectContaining({ actionUrl: '/account/billing' })
  );
});
it('respects recent legacy reminders but ignores older term evidence', async () => {
  const old = await fixture(),
    recent = await fixture();
  for (const entry of [old, recent])
    await db.insert(cmsAuditLog).values({
      userId: null,
      action: 'dunning.expiring',
      entityType: 'subscription',
      entityId: entry.id,
      createdAt:
        entry === old
          ? sql`(clock_timestamp() at time zone 'UTC') - interval '30 days'`
          : new Date(),
      metadata: { orgId: entry.orgId, daysLeft: 1 },
    });
  await checkExpiringSubscriptions();
  expect(notify).toHaveBeenCalledExactlyOnceWith(
    old.orgId,
    expect.objectContaining({ actionUrl: '/account/billing' })
  );
});

it('never downgrades a still-paid or grace-covered term during expiry sweeps', async () => {
  const paid = await fixture(),
    grace = await fixture(),
    renewed = await fixture(),
    extended = await fixture(),
    expired = await fixture(),
    overdue = await fixture();
  const past = new Date(Date.now() - 86400000),
    future = new Date(Date.now() + 86400000);
  const late = {
    status: 'past_due',
    updatedAt: new Date(Date.now() - 35 * 86400000),
  };
  for (const [item, patch] of [
    [paid, { currentPeriodEnd: future, gracePeriodEndsAt: past }],
    [grace, { currentPeriodEnd: past, gracePeriodEndsAt: future }],
    [renewed, { ...late, currentPeriodEnd: future }],
    [extended, { ...late, currentPeriodEnd: past, gracePeriodEndsAt: future }],
    [expired, { currentPeriodEnd: past }],
    [overdue, { ...late, currentPeriodEnd: past }],
  ] as const) {
    await db
      .update(saasSubscriptions)
      .set(patch)
      .where(eq(saasSubscriptions.id, item.id));
  }
  await checkExpiredSubscriptions();
  await checkGracePeriods();
  await checkLongOverdueSubscriptions();
  const rows = await db
    .select({
      id: saasSubscriptions.id,
      status: saasSubscriptions.status,
      planId: saasSubscriptions.planId,
    })
    .from(saasSubscriptions)
    .where(inArray(saasSubscriptions.id, ids))
    .limit(6);
  for (const item of [paid, grace])
    expect(rows).toContainEqual({
      id: item.id,
      status: 'active',
      planId: 'pro',
    });
  for (const item of [renewed, extended])
    expect(rows).toContainEqual({
      id: item.id,
      status: 'past_due',
      planId: 'pro',
    });
  expect(rows).toContainEqual({
    id: expired.id,
    status: 'past_due',
    planId: 'pro',
  });
  expect(rows).toContainEqual({
    id: overdue.id,
    status: 'canceled',
    planId: 'free',
  });
  expect(notify).toHaveBeenCalledTimes(2);
  for (const item of [expired, overdue])
    expect(notify).toHaveBeenCalledWith(
      item.orgId,
      expect.objectContaining({ actionUrl: '/account/billing' })
    );
});

it('emails only a verified, writable billing owner in a shared organization', async () => {
  const { orgId } = await fixture();
  const ids: string[] = [];
  try {
    for (const kind of ['member', 'banned', 'unverified', 'held', 'owner']) {
      const id = crypto.randomUUID();
      ids.push(id);
      await db.insert(user).values({
        id,
        name: kind,
        email: id + '@example.invalid',
        emailVerified: kind !== 'unverified',
        banned: kind === 'banned',
      });
      await db.insert(member).values({
        id: crypto.randomUUID(),
        userId: id,
        organizationId: orgId,
        role: kind === 'member' ? 'member' : 'owner',
        createdAt: new Date(),
      });
      if (kind === 'held') await blockUserWrites(db, id);
    }
    await checkExpiringSubscriptions();
    expect(mail).toHaveBeenCalledTimes(1);
    expect(mail).toHaveBeenCalledWith(
      ids.at(-1) + '@example.invalid',
      'subscription-expiring',
      expect.objectContaining({
        expiresIn: expect.stringMatching(/^(today|tomorrow)$/),
      }),
      {
        accountId: ids.at(-1),
        ownerOrganizationId: orgId,
        ownerRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
        locale: 'en',
      }
    );
    const job = mail.mock.calls[0];
    if (!job) throw Error('Missing reminder');
    const pending = () =>
      billingNoticeCurrent(orgId, job[1], job[3].ownerRevision, job[2]);
    expect(await pending()).toBe(true);
    await db
      .update(saasSubscriptions)
      .set({ lastGrantPeriodKey: 'test-only', updatedAt: new Date() })
      .where(eq(saasSubscriptions.organizationId, orgId));
    expect(await pending()).toBe(true);
    await db
      .update(saasSubscriptions)
      .set({
        currentPeriodEnd: sql`current_period_end + interval '1 microsecond'`,
      })
      .where(eq(saasSubscriptions.organizationId, orgId));
    expect(await pending()).toBe(false);
    await db
      .update(saasSubscriptions)
      .set({ currentPeriodEnd: new Date(Date.now() - 86400000) })
      .where(eq(saasSubscriptions.organizationId, orgId));
    await checkExpiredSubscriptions();
    const expired = mail.mock.calls[1];
    if (!expired) throw Error('Missing expiry');
    const stillExpired = () =>
      billingNoticeCurrent(
        orgId,
        expired[1],
        expired[3].ownerRevision,
        expired[2]
      );
    expect(await stillExpired()).toBe(true);
    await db
      .update(saasSubscriptions)
      .set({ updatedAt: new Date(Date.now() - 35 * 86400000) })
      .where(eq(saasSubscriptions.organizationId, orgId));
    await checkLongOverdueSubscriptions();
    expect(await stillExpired()).toBe(false);
    const canceled = mail.mock.calls[2];
    if (!canceled) throw Error('Missing cancellation');
    const stillCanceled = () =>
      billingNoticeCurrent(
        orgId,
        canceled[1],
        canceled[3].ownerRevision,
        canceled[2]
      );
    expect(await stillCanceled()).toBe(true);
    await db.insert(saasSubscriptions).values({
      organizationId: orgId,
      providerId: 'manual',
      providerCustomerId: orgId,
      planId: 'pro',
      currentPeriodEnd: new Date(Date.now() + 86400000),
      status: 'active',
    });
    expect(await stillCanceled()).toBe(false);
  } finally {
    await db.delete(member).where(eq(member.organizationId, orgId));
    await db
      .delete(userWriteFences)
      .where(inArray(userWriteFences.userId, ids));
    await db.delete(user).where(inArray(user.id, ids));
  }
});

it('passes a full page of deferred owners at the same microsecond without claiming them', async () => {
  const prefix = crypto.randomUUID();
  const keys = Array.from({ length: 201 }, (_, index) => ({
    org: crypto.randomUUID(),
    id: prefix + String(index).padStart(3, '0'),
  }));
  orgs.push(...keys.map((k) => k.org));
  ids.push(...keys.map((k) => k.id));
  const owners: [string, string] = [crypto.randomUUID(), crypto.randomUUID()];
  const hour = new Date().getUTCHours();
  const zone = (desired: number) => {
    const offset = ((desired - hour + 36) % 24) - 12;
    return offset === 0
      ? 'UTC'
      : 'Etc/GMT' + (offset > 0 ? '-' : '+') + Math.abs(offset);
  };
  try {
    await db.insert(user).values(
      owners.map((id, i) => ({
        id,
        name: 'Test owner',
        email: id + '@example.invalid',
        emailVerified: true,
        banned: false,
        timezone: zone(i === 0 ? 2 : 13),
      }))
    );
    await db
      .insert(organization)
      .values(
        keys.map(({ org }) => ({ id: org, name: 'Synthetic page', slug: org }))
      );
    await db.insert(member).values(
      keys.map(({ org }, i) => ({
        id: crypto.randomUUID(),
        userId: i === 200 ? owners[1] : owners[0],
        organizationId: org,
        role: 'owner',
        createdAt: new Date(),
      }))
    );
    await db.insert(saasSubscriptions).values(
      keys.map(({ org, id }) => ({
        id,
        organizationId: org,
        providerId: 'manual',
        providerCustomerId: org,
        planId: 'pro',
        status: 'active',
        currentPeriodEnd: sql`date_trunc('second', now() at time zone 'UTC') + interval '4 days 123456 microseconds'`,
      }))
    );
    await checkExpiringSubscriptions();
    await checkExpiringSubscriptions();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      keys.at(-1)?.org,
      expect.objectContaining({ actionUrl: '/account/billing' })
    );
    expect(mail).toHaveBeenCalledTimes(1);
    expect(mail).toHaveBeenCalledWith(
      owners[1] + '@example.invalid',
      'subscription-expiring',
      expect.anything(),
      {
        accountId: owners[1],
        ownerOrganizationId: keys.at(-1)?.org,
        ownerRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
        locale: 'en',
      }
    );
  } finally {
    await db.delete(member).where(inArray(member.userId, owners));
    await db.delete(user).where(inArray(user.id, owners));
  }
});
