/**
 * Integration test for `sendReverseTrialWarnings` against a real DB.
 *
 * Covers the cron path the unit tests can't:
 *  - the org→owner join via `member` + `user` (real foreign keys)
 *  - daysLeft windowing inside Postgres interval math (`now() + N days`)
 *  - per-user `cms_user_preferences` idempotency flag prevents duplicate sends
 *  - canceled trials are skipped (status filter on the trialing-end query)
 *
 * The email enqueue is mocked — we don't need a real BullMQ worker; we just
 * assert that the path through the function reaches it with the right args.
 *
 * In a separate file from `reverse-trial.db.test.ts` so the email mock
 * doesn't bleed into the other integration tests.
 */
import { billingNoticeCurrent } from '../lib/billing-email';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearReverseTrialConfig,
  grantReverseTrialOnSignup,
  sendReverseTrialWarnings,
  setReverseTrialConfig,
} from '@/core-subscriptions/lib/reverse-trial';
import { saasSubscriptions } from '@/core-subscriptions/schema/subscriptions';
import { getScope, withScopeAsync } from '@/core/lib/infra/scope';
import { setRegisteredSites } from '@/core/lib/site/registry';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import { cmsUserPreferences } from '@/server/db/schema/user-preferences';

const { enqueueMock, origin } = vi.hoisted(() => ({
  enqueueMock: vi.fn(),
  origin: vi.fn(),
}));
vi.mock('@/lib/app-url-runtime', () => ({ getServerAppUrl: origin }));
vi.mock('@/core-subscriptions/deps', () => ({
  getSubscriptionsDeps: () => ({ getPlan: () => ({ name: 'Pro' }) }),
}));
vi.mock('@/core/lib/email', () => ({ enqueueTemplateEmail: enqueueMock }));

/** Create user + personal org + owner member; return both ids. */
async function makeUserAndOrg(
  label: string
): Promise<{ userId: string; orgId: string }> {
  const userId = crypto.randomUUID();
  await db.insert(user).values({
    id: userId,
    name: `Owner ${label}`,
    email: `${label}-${userId.slice(0, 8)}@test.local`,
    emailVerified: true,
    role: 'user',
    banned: false,
  });
  const orgId = crypto.randomUUID();
  await db.insert(organization).values({
    id: orgId,
    name: `org-${label}`,
    slug: `${label}-${orgId.slice(0, 8)}`,
    createdAt: new Date(),
  });
  await db.insert(member).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    userId,
    role: 'owner',
    createdAt: new Date(),
  });
  return { userId, orgId };
}

beforeEach(async () => {
  enqueueMock.mockClear();
  origin.mockReturnValue('https://brand.example.test/old-path');
  clearReverseTrialConfig();
  // Order matters: subscriptions → member → org → prefs → user (FK chain).
  await db.delete(saasSubscriptions);
  await db.delete(member);
  await db.delete(organization);
  await db.delete(cmsUserPreferences);
  await db.delete(user);
});

afterAll(() => {
  clearReverseTrialConfig();
});

describe('sendReverseTrialWarnings (DB)', () => {
  it('sends a D-3 warning, records an idempotency flag, and skips on re-run', async () => {
    setReverseTrialConfig({ plan: 'pro', days: 14 });
    const { userId, orgId } = await makeUserAndOrg('d3');
    await grantReverseTrialOnSignup(orgId);
    const trialEnd = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    await db
      .update(saasSubscriptions)
      .set({ trialEnd })
      .where(eq(saasSubscriptions.organizationId, orgId));

    await sendReverseTrialWarnings();

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    const [to, template, vars] = enqueueMock.mock.calls[0] as [
      string,
      string,
      Record<string, string>,
    ];
    expect(to).toMatch(/^d3-[0-9a-f]{8}@test\.local$/);
    expect(template).toBe('trial-ending');
    expect(vars.daysLeft).toBe('3');
    expect(vars.daysPlural).toBe('s');
    expect(vars.firstName).toBe('Owner'); // first token of "Owner d3"

    // Idempotency flag was written
    const [prefs] = await db
      .select()
      .from(cmsUserPreferences)
      .where(eq(cmsUserPreferences.userId, userId));
    if (!prefs) throw Error('Missing trial preferences');
    const data = prefs.data as Record<string, boolean>;
    const flagKey = Object.keys(data).find((k) =>
      k.startsWith('reverseTrialWarn3d:')
    );
    expect(flagKey).toBeDefined();
    if (!flagKey) throw Error('Missing trial flag');
    expect(data[flagKey]).toBe(true);

    // Second run: must not re-send
    enqueueMock.mockClear();
    await sendReverseTrialWarnings();
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('uses singular "day" for D-1 warnings', async () => {
    setReverseTrialConfig({ plan: 'pro', days: 14 });
    const { orgId } = await makeUserAndOrg('d1');
    await grantReverseTrialOnSignup(orgId);
    await db
      .update(saasSubscriptions)
      .set({ trialEnd: new Date(Date.now() + 1 * 24 * 60 * 60 * 1000) })
      .where(eq(saasSubscriptions.organizationId, orgId));

    await sendReverseTrialWarnings();

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    const vars = enqueueMock.mock.calls[0][2] as Record<string, string>;
    expect(vars.daysLeft).toBe('1');
    expect(vars.daysPlural).toBe(''); // singular
  });

  it('does not send for trials outside the D-3 and D-1 windows', async () => {
    setReverseTrialConfig({ plan: 'pro', days: 14 });
    const { orgId } = await makeUserAndOrg('outside');
    await grantReverseTrialOnSignup(orgId);
    // ~7 days away: outside [0.5, 1.5] and outside [2.5, 3.5]
    await db
      .update(saasSubscriptions)
      .set({ trialEnd: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) })
      .where(eq(saasSubscriptions.organizationId, orgId));

    await sendReverseTrialWarnings();
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('does not send for canceled trials, even when trial_end is in the D-3 window', async () => {
    setReverseTrialConfig({ plan: 'pro', days: 14 });
    const { orgId } = await makeUserAndOrg('canceled');
    await grantReverseTrialOnSignup(orgId);
    await db
      .update(saasSubscriptions)
      .set({
        trialEnd: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
        status: 'canceled',
      })
      .where(eq(saasSubscriptions.organizationId, orgId));

    await sendReverseTrialWarnings();
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('is a no-op when reverse trial is not configured', async () => {
    // Note: no setReverseTrialConfig call.
    const { orgId } = await makeUserAndOrg('noconfig');
    // Manually plant a trial row (without configured reverse trial)
    await db.insert(saasSubscriptions).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      providerId: 'trial',
      providerCustomerId: `trial:${orgId}`,
      planId: 'pro',
      status: 'trialing',
      trialEnd: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
    });

    await sendReverseTrialWarnings();
    expect(enqueueMock).not.toHaveBeenCalled();
  });
});

async function expiringTrial(label: string) {
  setReverseTrialConfig({ plan: 'pro', days: 14 });
  const owner = await makeUserAndOrg(label);
  await grantReverseTrialOnSignup(owner.orgId);
  const trialEnd = new Date(Date.now() + 3 * 86400000);
  await db
    .update(saasSubscriptions)
    .set({ trialEnd })
    .where(eq(saasSubscriptions.organizationId, owner.orgId));
  return { ...owner, trialEnd };
}
it('claims once for concurrent schedulers and uses the runtime brand', async () => {
  const { userId, orgId } = await expiringTrial('parallel');
  await db.insert(cmsUserPreferences).values({ userId, data: { keep: true } });
  await Promise.all(
    Array.from({ length: 4 }, () => sendReverseTrialWarnings())
  );
  expect(enqueueMock).toHaveBeenCalledTimes(1);
  expect(enqueueMock).toHaveBeenCalledWith(
    expect.any(String),
    'trial-ending',
    expect.objectContaining({
      pricingUrl: 'https://brand.example.test/pricing',
    }),
    'en',
    {
      accountId: userId,
      ownerOrganizationId: orgId,
      ownerRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
    }
  );
  const [prefs] = await db
    .select()
    .from(cmsUserPreferences)
    .where(eq(cmsUserPreferences.userId, userId))
    .limit(1);
  expect(prefs?.data).toMatchObject({ keep: true });
});
it('respects legacy claims and does not choose between multiple owners', async () => {
  const { userId, trialEnd } = await expiringTrial('legacy');
  await db.insert(cmsUserPreferences).values({
    userId,
    data: {
      ['reverseTrialWarn3d:' + trialEnd.toISOString().slice(0, 10)]: true,
    },
  });
  const other = await expiringTrial('shared');
  await db.insert(member).values({
    id: crypto.randomUUID(),
    userId,
    organizationId: other.orgId,
    role: 'owner',
    createdAt: new Date(),
  });
  await sendReverseTrialWarnings();
  expect(enqueueMock).not.toHaveBeenCalled();
});
it('skips invalid origins without consuming a warning and checks the owner again', async () => {
  const { userId } = await expiringTrial('origin');
  origin.mockReturnValue('javascript:invalid');
  await sendReverseTrialWarnings();
  origin.mockReturnValue('https://brand.example.test');
  await db
    .update(user)
    .set({ emailVerified: false })
    .where(eq(user.id, userId));
  await sendReverseTrialWarnings();
  expect(enqueueMock).not.toHaveBeenCalled();
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, userId));
  await sendReverseTrialWarnings();
  expect(enqueueMock).toHaveBeenCalledTimes(1);
});
it('skips a trial superseded by a paid membership', async () => {
  const { orgId } = await expiringTrial('converted');
  await db.insert(saasSubscriptions).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    providerId: 'synthetic',
    providerCustomerId: orgId,
    planId: 'pro',
    status: 'active',
    currentPeriodStart: new Date(),
    currentPeriodEnd: new Date(Date.now() + 30 * 86400000),
  });
  await sendReverseTrialWarnings();
  expect(enqueueMock).not.toHaveBeenCalled();
});

it('drops a queued trial warning after conversion or a changed warning window', async () => {
  setReverseTrialConfig({ plan: 'pro', days: 14 });
  const { orgId } = await makeUserAndOrg('retry');
  await grantReverseTrialOnSignup(orgId);
  const trialEnd = new Date(Date.now() + 3 * 86400000);
  await db
    .update(saasSubscriptions)
    .set({ trialEnd })
    .where(eq(saasSubscriptions.organizationId, orgId));
  await sendReverseTrialWarnings();
  const call = enqueueMock.mock.calls[0];
  if (!call) throw Error('Expected trial job');
  const revision: unknown = call[4]?.ownerRevision;
  if (typeof revision !== 'string') throw Error('Expected term revision');
  const check = (now?: Date) =>
    billingNoticeCurrent(
      orgId,
      'trial-ending',
      revision,
      { daysLeft: '3' },
      now
    );
  expect(await check()).toBe(true);
  expect(await check(new Date(Date.now() + 86400000))).toBe(false);
  await db
    .update(saasSubscriptions)
    .set({ providerId: 'manual', status: 'active', trialEnd: null })
    .where(eq(saasSubscriptions.organizationId, orgId));
  expect(await check()).toBe(false);
});

it('waits for the designated site and never spends a trial claim in the wrong scope', async () => {
  const { userId } = await expiringTrial('brand');
  await db
    .update(user)
    .set({ lang: 'sk', timezone: 'Europe/Bratislava' })
    .where(eq(user.id, userId));
  const sites = [
    { id: 'one', name: 'First', origins: ['https://one.example.test'] },
    { id: 'two', name: 'Second', origins: ['https://two.example.test'] },
  ];
  try {
    setRegisteredSites(sites);
    vi.stubEnv('INDIGO_BILLING_SITE_ID', undefined);
    await sendReverseTrialWarnings();
    vi.stubEnv('INDIGO_BILLING_SITE_ID', 'removed');
    await sendReverseTrialWarnings();
    vi.stubEnv('INDIGO_BILLING_SITE_ID', 'two');
    await withScopeAsync('one', sendReverseTrialWarnings);
    expect(enqueueMock).not.toHaveBeenCalled();
    const seen: (string | null)[] = [];
    enqueueMock.mockImplementationOnce(async () => {
      seen.push(getScope());
    });
    await sendReverseTrialWarnings();
    expect(seen).toEqual(['two']);
    expect(enqueueMock.mock.calls[0]?.[3]).toBe('sk');
    expect(enqueueMock.mock.calls[0]?.[2].endsAt).toMatch(/\d{4}/);
    expect(enqueueMock.mock.calls[0]?.[2]).toMatchObject({
      pricingUrl: 'https://two.example.test/pricing',
    });
    expect(getScope()).toBeNull();
  } finally {
    vi.unstubAllEnvs();
    setRegisteredSites(null);
  }
});
