import { and, eq, inArray } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';

import {
  clearReverseTrialConfig,
  grantReverseTrialOnSignup,
  setReverseTrialConfig,
} from '@/core-subscriptions/lib/reverse-trial';
import {
  type SubscriptionActivationInput,
  activateSubscription,
} from '@/core-subscriptions/lib/subscription-activation';
import {
  cancelSubscription,
  getOrgByProviderSubscription,
  readSubscriptionRevision,
  updateSubscription,
} from '@/core-subscriptions/lib/subscription-service';
import {
  saasSubscriptions,
  saasTokenTransactions,
} from '@/core-subscriptions/schema/subscriptions';
import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const orgs: string[] = [];
afterEach(async () => {
  if (orgs.length)
    await db
      .delete(organization)
      .where(inArray(organization.id, orgs.splice(0)));
});
async function fixture(): Promise<SubscriptionActivationInput> {
  const id = crypto.randomUUID();
  orgs.push(id);
  await db
    .insert(organization)
    .values({ id, name: 'Synthetic activation fixture', slug: id });
  return {
    organizationId: id,
    providerId: 'synthetic',
    providerCustomerId: 'customer_' + id,
    planId: 'pro',
    interval: 'monthly',
    periodStart: new Date('2026-01-01Z'),
    periodEnd: new Date('2026-02-01Z'),
  };
}
async function rows(orgId: string) {
  return db
    .select()
    .from(saasSubscriptions)
    .where(eq(saasSubscriptions.organizationId, orgId))
    .limit(20);
}
async function seed(
  input: SubscriptionActivationInput,
  overrides: Partial<typeof saasSubscriptions.$inferInsert> = {}
) {
  const id = crypto.randomUUID();
  await db.insert(saasSubscriptions).values({
    id,
    organizationId: input.organizationId,
    providerId: input.providerId,
    providerCustomerId: input.providerCustomerId,
    planId: input.planId,
    status: 'active',
    interval: input.interval,
    currentPeriodStart: input.periodStart,
    currentPeriodEnd: input.periodEnd,
    ...overrides,
  });
  return id;
}
it('serializes concurrent unreferenced activation into one subscription without issuing tokens', async () => {
  const input = await fixture();
  const results = await Promise.all(
    Array.from({ length: 8 }, () => activateSubscription(input))
  );
  expect(results.filter((r) => r.created)).toHaveLength(1);
  expect(new Set(results.map((r) => r.subscriptionId)).size).toBe(1);
  expect(await rows(input.organizationId)).toHaveLength(1);
  expect(
    await db
      .select()
      .from(saasTokenTransactions)
      .where(eq(saasTokenTransactions.organizationId, input.organizationId))
      .limit(2)
  ).toHaveLength(0);
});
it('serializes concurrent referenced activations and keeps a stable identity on renewal', async () => {
  const input = {
    ...(await fixture()),
    providerSubscriptionId: 'sub_' + crypto.randomUUID(),
  };
  const results = await Promise.all(
    Array.from({ length: 5 }, () => activateSubscription(input))
  );
  expect(results.filter((r) => r.created)).toHaveLength(1);
  const next = {
    ...input,
    periodStart: new Date('2026-02-01Z'),
    periodEnd: new Date('2026-03-01Z'),
    interval: 'quarterly' as const,
    trialEnd: new Date('2026-02-05Z'),
  };
  const updated = await activateSubscription(next);
  expect(updated).toEqual({
    subscriptionId: results[0].subscriptionId,
    created: false,
  });
  expect(await rows(input.organizationId)).toEqual([
    expect.objectContaining({
      interval: 'quarterly',
      currentPeriodStart: next.periodStart,
      trialEnd: next.trialEnd,
    }),
  ]);
});
it('rejects another account claiming an existing provider reference without altering the owner', async () => {
  const a = await fixture(),
    b = await fixture(),
    ref = 'sub_' + crypto.randomUUID();
  await activateSubscription({ ...a, providerSubscriptionId: ref });
  await expect(
    activateSubscription({
      ...b,
      providerSubscriptionId: ref,
      planId: 'intruder',
    })
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await rows(b.organizationId)).toHaveLength(0);
  expect(await rows(a.organizationId)).toEqual([
    expect.objectContaining({
      planId: 'pro',
      providerCustomerId: a.providerCustomerId,
    }),
  ]);
});
it('arbitrates concurrent cross-account claims without transferring identity', async () => {
  const a = await fixture(),
    b = await fixture(),
    ref = 'sub_' + crypto.randomUUID();
  const outcomes = await Promise.allSettled([
    activateSubscription({ ...a, providerSubscriptionId: ref }),
    activateSubscription({ ...b, providerSubscriptionId: ref }),
  ]);
  expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.filter((r) => r.status === 'rejected')).toHaveLength(1);
  expect([
    ...(await rows(a.organizationId)),
    ...(await rows(b.organizationId)),
  ]).toHaveLength(1);
});
it('rejects another provider using the same reference', async () => {
  const input = {
    ...(await fixture()),
    providerSubscriptionId: 'sub_' + crypto.randomUUID(),
  };
  await activateSubscription(input);
  await expect(
    activateSubscription({ ...input, providerId: 'foreign' })
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await rows(input.organizationId)).toEqual([
    expect.objectContaining({ providerId: 'synthetic' }),
  ]);
});
it('rejects a conflicting customer identity', async () => {
  const input = await fixture();
  await activateSubscription(input);
  await expect(
    activateSubscription({ ...input, providerCustomerId: 'foreign_customer' })
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await rows(input.organizationId)).toEqual([
    expect.objectContaining({ providerCustomerId: input.providerCustomerId }),
  ]);
});
it('rejects multiple historical candidates instead of selecting an arbitrary row', async () => {
  const input = await fixture();
  await seed(input);
  await seed(input, { status: 'canceled' });
  const before = await rows(input.organizationId);
  await expect(
    activateSubscription({ ...input, planId: 'changed' })
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(await rows(input.organizationId)).toEqual(before);
});
it.each(['canceled', 'unpaid', 'refunded', 'future', 'upgraded'])(
  'requires an explicit target for a lone %s historical row',
  async (status) => {
    const input = await fixture();
    await seed(input, { status });
    await expect(activateSubscription(input)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(await rows(input.organizationId)).toEqual([
      expect.objectContaining({ status }),
    ]);
  }
);
it('never uses a referenced row for the implicit unreferenced fallback', async () => {
  const input = await fixture();
  await seed(input, { providerSubscriptionId: 'sub_' + crypto.randomUUID() });
  await expect(activateSubscription(input)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});
it('updates only the explicitly owned target among many historical rows', async () => {
  const input = await fixture(),
    first = await seed(input, { status: 'canceled' }),
    second = await seed(input);
  const result = await activateSubscription({
    ...input,
    subscriptionId: first,
    planId: 'selected',
  });
  expect(result).toEqual({ subscriptionId: first, created: false });
  const data = await rows(input.organizationId);
  expect(data.find((r) => r.id === first)?.planId).toBe('selected');
  expect(data.find((r) => r.id === second)?.planId).toBe('pro');
});
it('rejects a missing or foreign explicit target rather than inserting a replacement', async () => {
  const a = await fixture(),
    b = await fixture(),
    id = await seed(a);
  await expect(
    activateSubscription({ ...b, subscriptionId: id })
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(
    activateSubscription({ ...a, subscriptionId: crypto.randomUUID() })
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(await rows(b.organizationId)).toHaveLength(0);
});
it('requires explicit local and provider identities to agree', async () => {
  const input = await fixture(),
    id = await seed(input, { providerSubscriptionId: 'sub_a' });
  await expect(
    activateSubscription({
      ...input,
      subscriptionId: id,
      providerSubscriptionId: 'sub_b',
    })
  ).rejects.toMatchObject({ code: 'CONFLICT' });
});
it('keeps unrelated provider history outside implicit lookup', async () => {
  const input = await fixture();
  await seed(input, { providerId: 'other', status: 'canceled' });
  await activateSubscription(input);
  const own = await db
    .select()
    .from(saasSubscriptions)
    .where(
      and(
        eq(saasSubscriptions.organizationId, input.organizationId),
        eq(saasSubscriptions.providerId, input.providerId)
      )
    )
    .limit(2);
  expect(own).toHaveLength(1);
});
it('rejects invalid identity, empty provider reference and invalid periods before writing', async () => {
  const input = await fixture();
  await expect(
    activateSubscription({ ...input, organizationId: 'not-a-uuid' })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await expect(
    activateSubscription({ ...input, providerSubscriptionId: '' })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await expect(
    activateSubscription({ ...input, periodEnd: input.periodStart })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(await rows(input.organizationId)).toHaveLength(0);
});
it('requires the billing account to exist', async () => {
  const input = await fixture();
  await expect(
    activateSubscription({ ...input, organizationId: crypto.randomUUID() })
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('provider-scoped lifecycle operations cannot read, update or cancel another provider', async () => {
  const input = {
    ...(await fixture()),
    providerSubscriptionId: 'sub_' + crypto.randomUUID(),
  };
  await activateSubscription(input);
  expect(
    await getOrgByProviderSubscription('foreign', input.providerSubscriptionId)
  ).toBeNull();
  await updateSubscription('foreign', input.providerSubscriptionId, {
    planId: 'intruder',
    status: 'past_due',
  });
  await cancelSubscription('foreign', input.providerSubscriptionId);
  expect(await rows(input.organizationId)).toEqual([
    expect.objectContaining({ status: 'active', planId: 'pro' }),
  ]);
  expect(
    await getOrgByProviderSubscription(
      input.providerId,
      input.providerSubscriptionId
    )
  ).toBe(input.organizationId);
  await updateSubscription(input.providerId, input.providerSubscriptionId, {
    status: 'past_due',
  });
  expect(await rows(input.organizationId)).toEqual([
    expect.objectContaining({ status: 'past_due' }),
  ]);
  await cancelSubscription(input.providerId, input.providerSubscriptionId);
  expect(await rows(input.organizationId)).toEqual([
    expect.objectContaining({ status: 'canceled', planId: 'free' }),
  ]);
});
it('matching provider cancellation preserves a paid period-end entitlement', async () => {
  const input = {
    ...(await fixture()),
    providerSubscriptionId: 'sub_' + crypto.randomUUID(),
    periodEnd: new Date(Date.now() + 86400000),
  };
  await activateSubscription(input);
  await updateSubscription(input.providerId, input.providerSubscriptionId, {
    cancelAtPeriodEnd: true,
  });
  await cancelSubscription(input.providerId, input.providerSubscriptionId);
  expect(await rows(input.organizationId)).toEqual([
    expect.objectContaining({
      status: 'canceled',
      planId: 'pro',
      cancelAtPeriodEnd: true,
    }),
  ]);
});
it('preserves omitted dates and price on a partial activation replay', async () => {
  const input = {
    ...(await fixture()),
    providerSubscriptionId: 'sub_' + crypto.randomUUID(),
    providerPriceId: 'price_1',
  };
  await activateSubscription(input);
  await activateSubscription({
    ...input,
    periodStart: undefined,
    periodEnd: undefined,
    providerPriceId: undefined,
    providerCustomerId: '',
  });
  expect(await rows(input.organizationId)).toEqual([
    expect.objectContaining({
      currentPeriodStart: input.periodStart,
      currentPeriodEnd: input.periodEnd,
      providerPriceId: 'price_1',
      providerCustomerId: input.providerCustomerId,
    }),
  ]);
});
it('rejects a partial update that would create an invalid effective period', async () => {
  const input = {
    ...(await fixture()),
    providerSubscriptionId: 'sub_' + crypto.randomUUID(),
  };
  await activateSubscription(input);
  await expect(
    activateSubscription({
      ...input,
      periodStart: undefined,
      periodEnd: new Date('2025-01-01Z'),
    })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(await rows(input.organizationId)).toEqual([
    expect.objectContaining({ currentPeriodEnd: input.periodEnd }),
  ]);
});

it.each(['activation', 'update', 'trial'] as const)(
  'rejects delayed %s after personal account deletion but leaves shared organizations active',
  async (operation) => {
    const input = {
      ...(await fixture()),
      providerSubscriptionId: crypto.randomUUID(),
    };
    const subject = crypto.randomUUID(),
      peer = crypto.randomUUID();
    await db.insert(user).values(
      [subject, peer].map((id) => ({
        id,
        email: id + '@example.invalid',
        name: 'Synthetic',
      }))
    );
    try {
      await db.insert(member).values({
        id: crypto.randomUUID(),
        organizationId: input.organizationId,
        userId: subject,
        role: 'owner',
      });
      await seed(input, {
        providerSubscriptionId: input.providerSubscriptionId,
        status: 'canceled',
      });
      await blockUserWrites(db, subject, {
        mode: 'full',
        mayResume: false,
        authorize: async () => {},
      });
      const before = await rows(input.organizationId);
      setReverseTrialConfig({ plan: 'pro', days: 7 });
      const attempt = () =>
        operation === 'trial'
          ? grantReverseTrialOnSignup(input.organizationId)
          : operation === 'activation'
            ? activateSubscription(input)
            : updateSubscription(
                input.providerId,
                input.providerSubscriptionId,
                { status: 'active' }
              );
      if (operation === 'trial') await attempt();
      else
        await expect(attempt()).rejects.toMatchObject({
          code: 'PRECONDITION_FAILED',
        });
      expect(await rows(input.organizationId)).toEqual(before);
      await db.insert(member).values({
        id: crypto.randomUUID(),
        organizationId: input.organizationId,
        userId: peer,
        role: 'owner',
      });
      await blockUserWrites(db, peer);
      if (operation === 'trial') await attempt();
      else
        await expect(attempt()).rejects.toMatchObject({
          code: 'PRECONDITION_FAILED',
        });
      expect(await rows(input.organizationId)).toEqual(before);
      await db.delete(userWriteFences).where(eq(userWriteFences.userId, peer));
      await attempt();
      expect(
        (await rows(input.organizationId)).some(
          (r) => r.status === (operation === 'trial' ? 'trialing' : 'active')
        )
      ).toBe(true);
    } finally {
      clearReverseTrialConfig();
      await db
        .delete(userWriteFences)
        .where(inArray(userWriteFences.userId, [subject, peer]));
      await db.delete(user).where(inArray(user.id, [subject, peer]));
    }
  }
);

it('serializes duplicate reverse trial callbacks into one local trial', async () => {
  const input = await fixture();
  setReverseTrialConfig({ plan: 'pro', days: 7 });
  try {
    await Promise.all(
      Array.from({ length: 6 }, () =>
        grantReverseTrialOnSignup(input.organizationId)
      )
    );
    expect(await rows(input.organizationId)).toHaveLength(1);
  } finally {
    clearReverseTrialConfig();
  }
});

it('keeps renewed terms under late activation, update and invalid partial dates', async () => {
  const input = {
    ...(await fixture()),
    providerSubscriptionId: crypto.randomUUID(),
  };
  await activateSubscription(input);
  const { providerId, providerSubscriptionId: ref } = input;
  const next = {
    periodStart: new Date('2026-02-01Z'),
    periodEnd: new Date('2026-03-01Z'),
  };
  expect(await updateSubscription(providerId, ref, next, 'webhook')).toBe(
    input.organizationId
  );
  const before = await rows(input.organizationId);
  await expect(
    activateSubscription(input, undefined, 'webhook')
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await expect(
    updateSubscription(
      providerId,
      ref,
      {
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        planId: 'old',
      },
      'webhook'
    )
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await expect(
    updateSubscription(
      providerId,
      ref,
      { periodEnd: new Date('2026-02-20Z') },
      'webhook'
    )
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  for (const periodStart of [new Date('invalid'), next.periodEnd]) {
    await expect(
      updateSubscription(providerId, ref, { periodStart }, 'webhook')
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  }
  expect(await rows(input.organizationId)).toEqual(before);
});
it('serializes competing cancellations and prevents delayed webhooks from reopening a canceled plan', async () => {
  const input = {
    ...(await fixture()),
    providerSubscriptionId: crypto.randomUUID(),
    periodEnd: new Date(Date.now() + 86400000),
  };
  const { providerId, providerSubscriptionId: ref } = input;
  await activateSubscription(input);
  await updateSubscription(providerId, ref, { cancelAtPeriodEnd: true });
  const results = await Promise.all(
    Array.from({ length: 5 }, () => cancelSubscription(providerId, ref))
  );
  expect(results.filter(Boolean)).toEqual([
    { organizationId: input.organizationId, retained: true },
  ]);
  const before = await rows(input.organizationId);
  expect(before).toMatchObject([
    { status: 'canceled', planId: 'pro', cancelAtPeriodEnd: true },
  ]);
  await expect(
    activateSubscription(input, undefined, 'webhook')
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  for (const status of ['active', 'past_due']) {
    await expect(
      updateSubscription(
        providerId,
        ref,
        { status, cancelAtPeriodEnd: false },
        'webhook'
      )
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  }
  expect(await rows(input.organizationId)).toEqual(before);
});
it.each(['refunded', 'upgraded', 'incomplete_expired', 'expired'])(
  'preserves %s evidence on delayed cancellation or activation',
  async (status) => {
    const input = {
      ...(await fixture()),
      providerSubscriptionId: crypto.randomUUID(),
    };
    await seed(input, {
      providerSubscriptionId: input.providerSubscriptionId,
      status,
      cancelAtPeriodEnd: true,
    });
    const before = await rows(input.organizationId);
    expect(
      await cancelSubscription(input.providerId, input.providerSubscriptionId)
    ).toBeNull();
    await expect(
      activateSubscription(input, undefined, 'webhook')
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await rows(input.organizationId)).toEqual(before);
  }
);

it('refuses mismatched local, customer or account references on updates and cancellations under lock', async () => {
  const input = {
    ...(await fixture()),
    providerSubscriptionId: crypto.randomUUID(),
  };
  const { subscriptionId } = await activateSubscription(input);
  const {
    providerId,
    providerSubscriptionId: ref,
    organizationId,
    providerCustomerId,
  } = input;
  const identity = { subscriptionId, organizationId, providerCustomerId };
  const before = await rows(organizationId);
  for (const key of [
    'organizationId',
    'subscriptionId',
    'providerCustomerId',
  ]) {
    const mismatch = { ...identity, [key]: crypto.randomUUID() };
    await expect(
      updateSubscription(
        providerId,
        ref,
        { status: 'past_due' },
        'webhook',
        mismatch
      )
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      cancelSubscription(providerId, ref, mismatch)
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  }
  expect(await rows(organizationId)).toEqual(before);
  expect(
    await updateSubscription(
      providerId,
      ref,
      { cancelAtPeriodEnd: true },
      'webhook',
      identity
    )
  ).toBe(organizationId);
  expect(await cancelSubscription(providerId, ref, identity)).toMatchObject({
    organizationId,
  });
});

it('checks failed invoice evidence against the locked term without giving away another month', async () => {
  const input = {
    ...(await fixture()),
    providerSubscriptionId: crypto.randomUUID(),
  };
  await activateSubscription(input);
  const {
    providerId,
    providerSubscriptionId: ref,
    providerCustomerId,
    organizationId,
  } = input;
  const before = await rows(organizationId);
  const fail = (periodStart: Date, periodEnd: Date) =>
    updateSubscription(
      providerId,
      ref,
      { status: 'past_due', observedPeriod: { periodStart, periodEnd } },
      'webhook',
      { providerCustomerId }
    );
  await expect(
    fail(new Date('2025-12-01Z'), new Date('2026-01-01Z'))
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(await rows(organizationId)).toEqual(before);
  expect(await fail(new Date('2026-02-01Z'), new Date('2026-03-01Z'))).toBe(
    organizationId
  );
  expect(await rows(organizationId)).toMatchObject([
    {
      status: 'past_due',
      currentPeriodStart: input.periodStart,
      currentPeriodEnd: input.periodEnd,
    },
  ]);
});

it('rejects a stale same-term callback even when the displayed dates and updatedAt are unchanged', async () => {
  const input = await fixture();
  const ref = crypto.randomUUID();
  await seed(input, { providerSubscriptionId: ref });
  const revision = await readSubscriptionRevision(input.providerId, ref);
  expect(revision).toMatch(/^[a-f0-9]{64}$/);
  const old = await rows(input.organizationId);
  await db
    .update(saasSubscriptions)
    .set({ cancelAtPeriodEnd: true })
    .where(eq(saasSubscriptions.providerSubscriptionId, ref));
  const latest = await rows(input.organizationId);
  expect(latest[0]?.updatedAt).toEqual(old[0]?.updatedAt);
  const changes = [{ cancelAtPeriodEnd: false }, { status: 'past_due' }];
  for (const change of changes) {
    await expect(
      updateSubscription(input.providerId, ref, change, 'webhook', { revision })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  }
  expect(await rows(input.organizationId)).toEqual(latest);
  const fresh = await readSubscriptionRevision(input.providerId, ref);
  expect(fresh).not.toBe(revision);
  expect(
    await updateSubscription(
      input.providerId,
      ref,
      { cancelAtPeriodEnd: false },
      'webhook',
      { revision: fresh }
    )
  ).toBe(input.organizationId);
});
it('refuses a row created or removed during processor lookup', async () => {
  const input = await fixture(),
    ref = crypto.randomUUID();
  const missing = await readSubscriptionRevision(input.providerId, ref);
  expect(missing).toBeNull();
  const id = await seed(input, { providerSubscriptionId: ref });
  const change = { status: 'past_due' };
  await expect(
    updateSubscription(input.providerId, ref, change, 'webhook', {
      revision: missing,
    })
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  const revision = await readSubscriptionRevision(input.providerId, ref);
  await db.delete(saasSubscriptions).where(eq(saasSubscriptions.id, id));
  await expect(
    updateSubscription(input.providerId, ref, change, 'webhook', { revision })
  ).rejects.toMatchObject({ code: 'CONFLICT' });
});

it('requires the same subscription revision when a reviewed checkout is activated', async () => {
  const input = {
    ...(await fixture()),
    providerSubscriptionId: crypto.randomUUID(),
  };
  const ref = input.providerSubscriptionId;
  const apply = (revision: string | null) =>
    activateSubscription(input, undefined, 'webhook', revision);
  const created = await apply(null);
  expect(created.created).toBe(true);
  const old = await readSubscriptionRevision(input.providerId, ref);
  await db
    .update(saasSubscriptions)
    .set({ status: 'past_due' })
    .where(eq(saasSubscriptions.id, created.subscriptionId));
  const before = await rows(input.organizationId);
  for (const stale of [old, null]) {
    await expect(apply(stale)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await rows(input.organizationId)).toEqual(before);
  }
  const fresh = await readSubscriptionRevision(input.providerId, ref);
  expect(await apply(fresh)).toEqual({ ...created, created: false });
  const latest = await readSubscriptionRevision(input.providerId, ref);
  await db
    .delete(saasSubscriptions)
    .where(eq(saasSubscriptions.id, created.subscriptionId));
  await expect(apply(latest)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await rows(input.organizationId)).toEqual([]);
});
