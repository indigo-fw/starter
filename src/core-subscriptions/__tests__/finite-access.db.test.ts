import { TRPCError } from '@trpc/server';
import { eq, inArray, sql } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, expect, it } from 'vitest';

import {
  enableFinitePlanAccess,
  endFinitePlanAccess,
  getFinitePlanAccess,
  hasBillingContinuityHold,
  stageFinitePlanAccess,
} from '@/core-subscriptions/lib/finite-access';
import { type FiniteAccessProposal } from '@/core-subscriptions/lib/finite-access-contract';
import {
  eraseFiniteAccessIdentity,
  exportFiniteAccess,
} from '@/core-subscriptions/lib/finite-access-privacy';
import {
  saasBillingContinuity,
  saasFinitePlanAccess,
} from '@/core-subscriptions/schema/finite-access';
import {
  saasSubscriptionCheckouts,
  saasSubscriptions,
} from '@/core-subscriptions/schema/subscriptions';
import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { splitModuleMigrationSql } from '@/core/lib/module/database-sql';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const owners: string[] = [],
  organizations: string[] = [];
const digest = 'a'.repeat(64),
  endEvidence = 'b'.repeat(64);
const reviewed = async () => {};
beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local finite access database required');
});
afterEach(async () => {
  if (organizations.length)
    await db
      .delete(organization)
      .where(inArray(organization.id, organizations.splice(0)));
  if (owners.length) {
    const ids = owners.splice(0);
    await db.delete(user).where(inArray(user.id, ids));
    await db
      .delete(userWriteFences)
      .where(inArray(userWriteFences.userId, ids));
  }
});
async function fixture() {
  const userId = crypto.randomUUID(),
    organizationId = crypto.randomUUID(),
    id = crypto.randomUUID();
  owners.push(userId);
  organizations.push(organizationId);
  await db.insert(user).values({
    id: userId,
    name: 'Synthetic finite access',
    email: userId + '@example.invalid',
    ...nativeUserLifecycleFields(false, Date.now() - 86400000),
  });
  await db.insert(organization).values({
    id: organizationId,
    name: 'Synthetic finite access',
    slug: organizationId,
  });
  await db
    .insert(member)
    .values({ id: crypto.randomUUID(), organizationId, userId, role: 'owner' });
  const [time] = await db.execute<{
    started: string;
    ended: string;
    observed: string;
  }>(
    sql`SELECT to_char((clock_timestamp() AT TIME ZONE 'UTC')-interval '1 hour','YYYY-MM-DD HH24:MI:SS.US') started,to_char((clock_timestamp() AT TIME ZONE 'UTC')+interval '1 day','YYYY-MM-DD HH24:MI:SS.US') ended,to_char((clock_timestamp() AT TIME ZONE 'UTC')-interval '5 minutes','YYYY-MM-DD HH24:MI:SS.US') observed LIMIT 1`
  );
  if (!time) throw new Error('Synthetic clock unavailable');
  const proposal: FiniteAccessProposal = {
    id,
    organizationId,
    userId,
    sourceKey: 'synthetic:' + id,
    planId: 'pro',
    validFrom: time.started,
    validUntil: time.ended,
    reviewAfter: null,
    observedAt: time.observed,
    evidenceSha256: digest,
  };
  return { scope: { organizationId, userId }, proposal };
}
async function enabled() {
  const result = await fixture();
  await db.transaction(async (tx) => {
    await stageFinitePlanAccess(tx, result.proposal, reviewed);
    await enableFinitePlanAccess(
      tx,
      result.scope,
      result.proposal.id,
      digest,
      reviewed
    );
  });
  return result;
}
it('stages disabled with an independent collection hold and exact replay', async () => {
  const { scope, proposal } = await fixture();
  const first = await db.transaction((tx) =>
    stageFinitePlanAccess(tx, proposal, reviewed)
  );
  expect(first).toEqual({ id: proposal.id, state: 'staged', replay: false });
  expect(
    await db.transaction((tx) => getFinitePlanAccess(tx, scope))
  ).toBeNull();
  expect(
    await db.transaction((tx) =>
      hasBillingContinuityHold(tx, scope.organizationId)
    )
  ).toBe(true);
  expect(
    await db.transaction((tx) => stageFinitePlanAccess(tx, proposal, reviewed))
  ).toEqual({ ...first, replay: true });
  expect(
    await db
      .select()
      .from(saasSubscriptions)
      .where(eq(saasSubscriptions.organizationId, scope.organizationId))
      .limit(2)
  ).toEqual([]);
});
it('enables only explicitly and returns feature-only microsecond boundaries', async () => {
  const { scope, proposal } = await enabled();
  const access = await db.transaction((tx) => getFinitePlanAccess(tx, scope));
  expect(access).toEqual({
    kind: 'finite',
    id: proposal.id,
    planId: 'pro',
    validFrom: proposal.validFrom,
    validUntil: proposal.validUntil,
    reviewAfter: null,
    evidenceSha256: digest,
    paidPeriodVerified: false,
    authorizesPayments: false,
  });
  expect(
    await db.transaction((tx) =>
      enableFinitePlanAccess(tx, scope, proposal.id, digest, reviewed)
    )
  ).toEqual({ id: proposal.id, replay: true });
});
it.each(['enable', 'stage'] as const)(
  'rolls back %s when the project evidence verifier fails',
  async (action) => {
    const { scope, proposal } = await fixture();
    if (action === 'enable')
      await db.transaction((tx) =>
        stageFinitePlanAccess(tx, proposal, reviewed)
      );
    const fail = async () => {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Synthetic rejected evidence',
      });
    };
    await expect(
      db.transaction((tx) =>
        action === 'stage'
          ? stageFinitePlanAccess(tx, proposal, fail)
          : enableFinitePlanAccess(tx, scope, proposal.id, digest, fail)
      )
    ).rejects.toThrow('Synthetic rejected evidence');
    if (action === 'enable') {
      expect(
        await db.transaction((tx) => getFinitePlanAccess(tx, scope))
      ).toBeNull();
    } else {
      expect(
        await db
          .select()
          .from(saasFinitePlanAccess)
          .where(eq(saasFinitePlanAccess.organizationId, scope.organizationId))
          .limit(2)
      ).toEqual([]);
    }
    const records = await db
      .select()
      .from(saasBillingContinuity)
      .where(eq(saasBillingContinuity.organizationId, scope.organizationId))
      .limit(2);
    expect(records.length).toBe(action === 'stage' ? 0 : 1);
  }
);
it('rolls back the new access row when a conflicting collection record prevents staging', async () => {
  const { scope, proposal } = await fixture();
  await db.insert(saasBillingContinuity).values({
    id: crypto.randomUUID(),
    organizationId: scope.organizationId,
    userId: scope.userId,
    sourceKey: proposal.sourceKey,
    evidenceSha256: endEvidence,
  });
  await expect(
    db.transaction((tx) => stageFinitePlanAccess(tx, proposal, reviewed))
  ).rejects.toThrow(/evidence or state changed/);
  expect(
    await db
      .select()
      .from(saasFinitePlanAccess)
      .where(eq(saasFinitePlanAccess.organizationId, scope.organizationId))
      .limit(2)
  ).toEqual([]);
});
it.each(['validUntil', 'reviewAfter'] as const)(
  'expires by the actual database %s without releasing billing ownership',
  async (field) => {
    const { scope, proposal } = await enabled();
    await db
      .update(saasFinitePlanAccess)
      .set({
        [field]: sql`(clock_timestamp() AT TIME ZONE 'UTC')-interval '1 microsecond'`,
      })
      .where(eq(saasFinitePlanAccess.id, proposal.id));
    expect(
      await db.transaction((tx) => getFinitePlanAccess(tx, scope))
    ).toBeNull();
    expect(
      await db.transaction((tx) =>
        hasBillingContinuityHold(tx, scope.organizationId)
      )
    ).toBe(true);
  }
);
it('does not mistake a pending payment attempt for loss of finite access', async () => {
  const { scope } = await enabled();
  await db.insert(saasSubscriptionCheckouts).values({
    id: crypto.randomUUID(),
    organizationId: scope.organizationId,
    userId: scope.userId,
    providerId: 'synthetic',
    planId: 'pro',
    interval: 'monthly',
    status: 'pending',
  });
  expect(
    await db.transaction((tx) => getFinitePlanAccess(tx, scope))
  ).not.toBeNull();
});
it('refuses stale reviewed digests, drifted replay and foreign membership', async () => {
  const { scope, proposal } = await fixture();
  await db.transaction((tx) => stageFinitePlanAccess(tx, proposal, reviewed));
  await expect(
    db.transaction((tx) =>
      enableFinitePlanAccess(tx, scope, proposal.id, endEvidence, reviewed)
    )
  ).rejects.toThrow(/reviewed ownership/);
  await expect(
    db.transaction((tx) =>
      stageFinitePlanAccess(tx, { ...proposal, planId: 'changed' }, reviewed)
    )
  ).rejects.toThrow(/evidence or state changed/);
  const foreign = await fixture();
  await expect(
    db.transaction((tx) =>
      getFinitePlanAccess(tx, {
        organizationId: scope.organizationId,
        userId: foreign.scope.userId,
      })
    )
  ).rejects.toThrow(/reviewed ownership/);
});
it.each(['revoked', 'superseded'] as const)(
  'retains the collection hold after %s and never repairs the terminal replay',
  async (state) => {
    const { scope, proposal } = await enabled();
    expect(
      await db.transaction((tx) =>
        endFinitePlanAccess(tx, scope, proposal.id, digest, endEvidence, state)
      )
    ).toEqual({ id: proposal.id, replay: false });
    expect(
      await db.transaction((tx) =>
        endFinitePlanAccess(tx, scope, proposal.id, digest, endEvidence, state)
      )
    ).toEqual({ id: proposal.id, replay: true });
    await expect(
      db.transaction((tx) =>
        endFinitePlanAccess(
          tx,
          scope,
          proposal.id,
          digest,
          'c'.repeat(64),
          state
        )
      )
    ).rejects.toThrow(/evidence or state changed/);
    await expect(
      db.transaction((tx) =>
        enableFinitePlanAccess(tx, scope, proposal.id, digest, reviewed)
      )
    ).rejects.toThrow(/reviewed ownership/);
    expect(
      await db.transaction((tx) => getFinitePlanAccess(tx, scope))
    ).toBeNull();
    expect(
      await db.transaction((tx) =>
        hasBillingContinuityHold(tx, scope.organizationId)
      )
    ).toBe(true);
  }
);
it('does not fall back to imported features after a native subscription cancellation', async () => {
  const { scope } = await enabled();
  await db.insert(saasSubscriptions).values({
    organizationId: scope.organizationId,
    providerId: 'synthetic',
    providerCustomerId: 'synthetic',
    planId: 'pro',
    status: 'active',
    currentPeriodStart: new Date(Date.now() - 3600000),
    currentPeriodEnd: new Date(Date.now() - 1000),
  });
  await db
    .update(saasSubscriptions)
    .set({ status: 'canceled' })
    .where(eq(saasSubscriptions.organizationId, scope.organizationId));
  await db
    .delete(saasSubscriptions)
    .where(eq(saasSubscriptions.organizationId, scope.organizationId));
  expect(
    await db.transaction((tx) => getFinitePlanAccess(tx, scope))
  ).toBeNull();
  expect(
    await db.transaction((tx) =>
      hasBillingContinuityHold(tx, scope.organizationId)
    )
  ).toBe(true);
});
it('blocks current bans and durable erasure immediately', async () => {
  const { scope } = await enabled();
  await db.update(user).set({ banned: true }).where(eq(user.id, scope.userId));
  await expect(
    db.transaction((tx) => getFinitePlanAccess(tx, scope))
  ).rejects.toThrow(/lifecycle is unavailable/);
  await db.update(user).set({ banned: false }).where(eq(user.id, scope.userId));
  await blockUserWrites(db, scope.userId);
  await expect(
    db.transaction((tx) => getFinitePlanAccess(tx, scope))
  ).rejects.toThrow(/reviewed ownership/);
});
it('exports both owned records, erases access and detaches identity without clearing the hold', async () => {
  const { scope } = await enabled();
  const before = await exportFiniteAccess(scope.userId);
  expect(before.finiteAccess).toHaveLength(1);
  expect(before.billingContinuity).toHaveLength(1);
  const foreign = await fixture();
  expect(await exportFiniteAccess(foreign.scope.userId)).toEqual({
    finiteAccess: [],
    billingContinuity: [],
    existingCancellations: [],
  });
  await expect(eraseFiniteAccessIdentity(scope.userId)).rejects.toThrow(
    /erasure has not started/
  );
  await blockUserWrites(db, scope.userId);
  await eraseFiniteAccessIdentity(scope.userId);
  await eraseFiniteAccessIdentity(scope.userId);
  expect(await exportFiniteAccess(scope.userId)).toEqual({
    finiteAccess: [],
    billingContinuity: [],
    existingCancellations: [],
  });
  expect(
    await db.transaction((tx) =>
      hasBillingContinuityHold(tx, scope.organizationId)
    )
  ).toBe(true);
  const [hold] = await db
    .select()
    .from(saasBillingContinuity)
    .where(eq(saasBillingContinuity.organizationId, scope.organizationId))
    .limit(1);
  expect(hold?.userId).toBeNull();
  expect(hold?.state).toBe('held');
});
it('rejects root-client use instead of silently borrowing another connection', async () => {
  const { scope, proposal } = await fixture();
  await expect(
    Reflect.apply(stageFinitePlanAccess, undefined, [db, proposal, reviewed])
  ).rejects.toThrow(/reviewed ownership/);
  await expect(
    Reflect.apply(getFinitePlanAccess, undefined, [db, scope])
  ).rejects.toThrow(/reviewed ownership/);
  await expect(
    Reflect.apply(hasBillingContinuityHold, undefined, [
      db,
      scope.organizationId,
    ])
  ).rejects.toThrow(/reviewed ownership/);
});

it('keeps access before a future native start, then preserves its cutoff even if the native row is deleted', async () => {
  const { scope, proposal } = await enabled();
  const starts = new Date(Date.now() + 3600000),
    ends = new Date(Date.now() + 7200000);
  const [native] = await db
    .insert(saasSubscriptions)
    .values({
      organizationId: scope.organizationId,
      providerId: 'synthetic',
      providerCustomerId: 'synthetic',
      planId: 'pro',
      status: 'active',
      currentPeriodStart: starts,
      currentPeriodEnd: ends,
    })
    .returning({ id: saasSubscriptions.id });
  expect(native).toBeDefined();
  const expected = starts.toISOString().replace('T', ' ').replace('Z', '000');
  expect(
    (await db.transaction((tx) => getFinitePlanAccess(tx, scope)))?.validUntil
  ).toBe(expected);
  await db
    .delete(saasSubscriptions)
    .where(eq(saasSubscriptions.organizationId, scope.organizationId));
  expect(
    (await db.transaction((tx) => getFinitePlanAccess(tx, scope)))?.validUntil
  ).toBe(expected);
  await expect(
    db
      .update(saasFinitePlanAccess)
      .set({ nativeSuccessorAt: null, nativeSuccessorId: null })
      .where(eq(saasFinitePlanAccess.id, proposal.id))
  ).rejects.toThrow();
  await expect(
    db
      .update(saasFinitePlanAccess)
      .set({ nativeSuccessorAt: proposal.validUntil })
      .where(eq(saasFinitePlanAccess.id, proposal.id))
  ).rejects.toThrow();
});
it('does not suppress valid access for an incomplete native payment attempt', async () => {
  const { scope } = await enabled();
  await db.insert(saasSubscriptions).values({
    organizationId: scope.organizationId,
    providerId: 'synthetic',
    providerCustomerId: 'synthetic',
    planId: 'pro',
    status: 'incomplete',
    currentPeriodStart: new Date(Date.now() - 1000),
    currentPeriodEnd: new Date(Date.now() + 3600000),
  });
  expect(
    await db.transaction((tx) => getFinitePlanAccess(tx, scope))
  ).not.toBeNull();
  await db
    .update(saasSubscriptions)
    .set({ status: 'active' })
    .where(eq(saasSubscriptions.organizationId, scope.organizationId));
  expect(
    await db.transaction((tx) => getFinitePlanAccess(tx, scope))
  ).toBeNull();
});
it('serializes concurrent staging and leaves exactly one grant and one collection hold', async () => {
  const { scope, proposal } = await fixture();
  const results = await Promise.all([
    db.transaction((tx) => stageFinitePlanAccess(tx, proposal, reviewed)),
    db.transaction((tx) => stageFinitePlanAccess(tx, proposal, reviewed)),
  ]);
  expect(results.map((row) => row.replay).sort()).toEqual([false, true]);
  expect(
    await db
      .select()
      .from(saasFinitePlanAccess)
      .where(eq(saasFinitePlanAccess.organizationId, scope.organizationId))
      .limit(2)
  ).toHaveLength(1);
  expect(
    await db
      .select()
      .from(saasBillingContinuity)
      .where(eq(saasBillingContinuity.organizationId, scope.organizationId))
      .limit(2)
  ).toHaveLength(1);
});
it('installs actual write fences and rejects a released hold with missing release evidence', async () => {
  const { scope, proposal } = await fixture();
  await blockUserWrites(db, scope.userId);
  await expect(
    db.insert(saasFinitePlanAccess).values(proposal)
  ).rejects.toThrow();
  await expect(
    db.insert(saasBillingContinuity).values({
      id: proposal.id,
      organizationId: scope.organizationId,
      userId: scope.userId,
      sourceKey: proposal.sourceKey,
      evidenceSha256: digest,
    })
  ).rejects.toThrow();
  const active = await enabled();
  await expect(
    db
      .update(saasBillingContinuity)
      .set({ state: 'released', releasedAt: active.proposal.validFrom })
      .where(eq(saasBillingContinuity.id, active.proposal.id))
  ).rejects.toThrow();
  await blockUserWrites(db, active.scope.userId);
  await expect(
    db
      .update(saasFinitePlanAccess)
      .set({ planId: 'changed' })
      .where(eq(saasFinitePlanAccess.id, active.proposal.id))
  ).rejects.toThrow();
  expect(
    await db.transaction((tx) =>
      hasBillingContinuityHold(tx, active.scope.organizationId)
    )
  ).toBe(true);
});
it('exports more than a page without truncating either owned collection', async () => {
  const { scope, proposal } = await fixture();
  const records = Array.from({ length: 251 }, () => {
    const id = crypto.randomUUID();
    return {
      ...proposal,
      id,
      sourceKey: 'synthetic:' + id,
      state: 'revoked',
      endedAt: proposal.observedAt,
      endEvidenceSha256: endEvidence,
    };
  });
  await db.insert(saasFinitePlanAccess).values(records);
  await db.insert(saasBillingContinuity).values(
    records.map((row) => ({
      id: row.id,
      organizationId: scope.organizationId,
      userId: scope.userId,
      sourceKey: row.sourceKey,
      evidenceSha256: digest,
    }))
  );
  const result = await exportFiniteAccess(scope.userId);
  expect(result.finiteAccess).toHaveLength(251);
  expect(result.billingContinuity).toHaveLength(251);
  expect(new Set(result.finiteAccess.map((row) => row.id)).size).toBe(251);
});

it.each(['disabled-trigger', 'changed-function'] as const)(
  'refuses owned invariant drift: %s',
  async (kind) => {
    const statements = splitModuleMigrationSql(
      readFileSync(
        new URL('../database/0001_finite_access_fences.sql', import.meta.url),
        'utf8'
      )
    );
    await expect(
      db.transaction(async (tx) => {
        if (kind === 'disabled-trigger')
          await tx.execute(
            sql`ALTER TABLE public.saas_finite_plan_access DISABLE TRIGGER indigo_user_write_fence`
          );
        else
          await tx.execute(
            sql`CREATE OR REPLACE FUNCTION public.indigo_finite_access_successor_guard() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END;'`
          );
        for (const statement of statements)
          await tx.execute(sql.raw(statement));
      })
    ).rejects.toThrow(
      /Module invariant (requires explicit upgrade|is disabled or changed)/
    );
  }
);

it('does not deadlock a native activation while refusing staging against existing native history', async () => {
  const { scope, proposal } = await fixture();
  const [native] = await db
    .insert(saasSubscriptions)
    .values({
      organizationId: scope.organizationId,
      providerId: 'synthetic',
      providerCustomerId: 'synthetic',
      planId: 'pro',
      status: 'incomplete',
      currentPeriodStart: new Date(Date.now() - 1000),
      currentPeriodEnd: new Date(Date.now() + 3600000),
    })
    .returning({ id: saasSubscriptions.id });
  if (!native) throw new Error('Synthetic native attempt missing');
  let writer:
    Promise<{ completed: boolean; sqlState: string | null }> | undefined;
  let writerPid: number | undefined;
  const verify = async () => {
    writer = db
      .transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
        const [row] = await tx.execute<{ pid: number }>(
          sql`SELECT pg_backend_pid() pid LIMIT 1`
        );
        writerPid = row?.pid;
        await tx
          .update(saasSubscriptions)
          .set({ status: 'active' })
          .where(eq(saasSubscriptions.id, native.id));
      })
      .then(
        () => ({ completed: true, sqlState: null }),
        (error) => {
          const cause =
            error && typeof error === 'object' && 'cause' in error
              ? error.cause
              : error;
          const sqlState =
            cause &&
            typeof cause === 'object' &&
            'code' in cause &&
            typeof cause.code === 'string'
              ? cause.code
              : null;
          return { completed: false, sqlState };
        }
      );
    let observed = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (writerPid !== undefined) {
        const [row] = await db.execute<{ waiting: boolean }>(
          sql`SELECT cardinality(pg_blocking_pids(${writerPid}))>0 waiting LIMIT 1`
        );
        if (row?.waiting) {
          observed = true;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(observed).toBe(true);
  };
  try {
    await expect(
      db.transaction((tx) => stageFinitePlanAccess(tx, proposal, verify))
    ).rejects.toThrow();
  } finally {
    if (writer === undefined)
      throw new Error('Synthetic activation was not started');
    expect(await writer).toEqual({ completed: true, sqlState: null });
  }
  expect(
    await db
      .select()
      .from(saasFinitePlanAccess)
      .where(eq(saasFinitePlanAccess.organizationId, scope.organizationId))
      .limit(2)
  ).toEqual([]);
});
