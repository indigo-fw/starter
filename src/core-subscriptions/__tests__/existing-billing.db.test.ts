import {
  applyExistingBillerHandover,
  cancelExistingMembership,
  readExistingCancellation,
  recordVerifiedExistingCancellation,
  reserveExistingCancellation,
} from '../lib/existing-billing';
import { cancelExistingMembershipFromBrowser } from '../lib/existing-billing-browser';
import {
  type ExistingBillerAdapter,
  type ExistingBillingRequest,
  existingBillerHandover,
  existingBillingDigest,
} from '../lib/existing-billing-contract';
import { createExistingBillingQueue } from '../lib/existing-billing-queue';
import {
  hasBillingContinuityHold,
  stageFinitePlanAccess,
} from '../lib/finite-access';
import {
  eraseFiniteAccessIdentity,
  exportFiniteAccess,
} from '../lib/finite-access-privacy';
import { saasExistingCancellations } from '../schema/existing-billing';
import {
  saasBillingContinuity,
  saasFinitePlanAccess,
} from '../schema/finite-access';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';

import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { db } from '@/server/db';
import { session, user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const owners: string[] = [],
  orgs: string[] = [],
  evidence = 'a'.repeat(64),
  responseEvidence = 'b'.repeat(64);
beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    url.hostname !== '127.0.0.1' ||
    url.port !== '51886' ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Owned disposable billing database required');
});
afterEach(async () => {
  if (orgs.length) {
    await db
      .delete(saasExistingCancellations)
      .where(inArray(saasExistingCancellations.organizationId, orgs));
    await db
      .delete(organization)
      .where(inArray(organization.id, orgs.splice(0)));
  }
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
  orgs.push(organizationId);
  await db.insert(user).values({
    id: userId,
    name: 'Synthetic billing',
    email: userId + '@example.invalid',
    ...nativeUserLifecycleFields(false, Date.now() - 86400000),
  });
  await db.insert(organization).values({
    id: organizationId,
    name: 'Synthetic billing',
    slug: organizationId,
  });
  await db
    .insert(member)
    .values({ id: crypto.randomUUID(), userId, organizationId, role: 'owner' });
  const scope = { userId, organizationId };
  await db.transaction((tx) =>
    stageFinitePlanAccess(
      tx,
      {
        ...scope,
        id,
        sourceKey: 'synthetic:' + id,
        planId: 'pro',
        validFrom: '2026-01-01 00:00:00.000000',
        validUntil: '2099-01-01 00:00:00.000000',
        observedAt: '2026-01-02 00:00:00.000000',
        reviewAfter: null,
        evidenceSha256: evidence,
      },
      async () => {}
    )
  );
  return {
    scope,
    adapter: {
      cancel: vi.fn(async (_request: ExistingBillingRequest) => ({
        state: 'confirmed' as const,
        evidenceSha256: responseEvidence,
      })),
      observe: vi.fn(async (_request: ExistingBillingRequest) => ({
        state: 'confirmed' as const,
        evidenceSha256: responseEvidence,
      })),
    } satisfies ExistingBillerAdapter,
  };
}
async function confirmed() {
  const f = await fixture(),
    result = await cancelExistingMembership(
      db,
      f.scope,
      crypto.randomUUID(),
      f.adapter
    ),
    reservation = await db.transaction((tx) =>
      reserveExistingCancellation(tx, f.scope, result.id)
    );
  return { ...f, request: reservation.request };
}
function proof(request: ExistingBillingRequest) {
  return existingBillerHandover.parse({
    request,
    cancellationEvidenceSha256: responseEvidence,
    sourceFenceId: crypto.randomUUID(),
    targetDeploymentId: crypto.randomUUID(),
    sourceSnapshotSha256: 'c'.repeat(64),
    sourceFinanceSha256: 'f'.repeat(64),
    sourceUsagePermanentlyBlocked: true,
    sourceBillingPermanentlyBlocked: true,
    hostedAgreementsStopped: true,
    externalCheckoutsTerminal: true,
    unresolvedPayments: 0,
    observedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  });
}
it('reserves one request across concurrent callers with different browser UUIDs', async () => {
  const f = await fixture(),
    reservations = await Promise.all(
      Array.from({ length: 4 }, () =>
        db.transaction((tx) =>
          reserveExistingCancellation(tx, f.scope, crypto.randomUUID())
        )
      )
    );
  expect(new Set(reservations.map((value) => value.request.id)).size).toBe(1);
  expect(reservations.filter((value) => !value.replay)).toHaveLength(1);
});
it('cancels an existing agreement while keeping collection held and without creating subscriptions or tokens', async () => {
  const f = await confirmed();
  expect(f.adapter.cancel).toHaveBeenCalledOnce();
  expect(
    await db.transaction((tx) => readExistingCancellation(tx, f.scope))
  ).toBe('confirmed');
  expect(
    await db.transaction((tx) =>
      hasBillingContinuityHold(tx, f.scope.organizationId)
    )
  ).toBe(true);
  expect(
    (
      await cancelExistingMembership(
        db,
        f.scope,
        crypto.randomUUID(),
        f.adapter
      )
    ).id
  ).toBe(f.request.id);
  expect(f.adapter.observe).not.toHaveBeenCalled();
  const [count] = await db.execute<{ total: number }>(
    sql`SELECT (SELECT count(*) FROM saas_subscriptions WHERE organization_id=${f.scope.organizationId})+(SELECT count(*) FROM saas_token_transactions WHERE organization_id=${f.scope.organizationId}) AS total LIMIT 1`
  );
  expect(Number(count?.total)).toBe(0);
});
it('retains an uncertain dispatch and observes the original UUID rather than issuing cancellation again', async () => {
  const f = await fixture();
  f.adapter.cancel.mockRejectedValueOnce(new Error('synthetic timeout'));
  const first = await cancelExistingMembership(
    db,
    f.scope,
    crypto.randomUUID(),
    f.adapter
  );
  expect(first.state).toBe('pending');
  const second = await cancelExistingMembership(
    db,
    f.scope,
    crypto.randomUUID(),
    f.adapter
  );
  expect(second).toEqual({ ...first, state: 'confirmed' });
  expect(f.adapter.cancel).toHaveBeenCalledOnce();
  expect(f.adapter.observe).toHaveBeenCalledOnce();
  expect(f.adapter.observe.mock.calls[0]?.[0]?.id).toBe(first.id);
});
it('keeps queued cancellation pending until an authenticated operator completion, then retains the collection hold', async () => {
  const f = await fixture(),
    queue = createExistingBillingQueue(),
    first = await cancelExistingMembership(
      db,
      f.scope,
      crypto.randomUUID(),
      queue
    );
  expect(first.state).toBe('pending');
  const { request } = await db.transaction((tx) =>
    reserveExistingCancellation(tx, f.scope, first.id)
  );
  const response = { state: 'confirmed', evidenceSha256: responseEvidence };
  await expect(
    db.transaction((tx) =>
      recordVerifiedExistingCancellation(
        tx,
        request,
        response,
        async () => false
      )
    )
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(
    await db.transaction((tx) => readExistingCancellation(tx, f.scope))
  ).toBe('pending');
  await expect(
    db.transaction((tx) =>
      recordVerifiedExistingCancellation(
        tx,
        { ...request, id: crypto.randomUUID() },
        response,
        async () => true
      )
    )
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(
    await db.transaction((tx) =>
      recordVerifiedExistingCancellation(
        tx,
        request,
        response,
        async () => true
      )
    )
  ).toEqual({ state: 'confirmed' });
  expect(
    await cancelExistingMembership(db, f.scope, crypto.randomUUID(), queue)
  ).toEqual({ id: first.id, state: 'confirmed' });
  expect(
    await db.transaction((tx) =>
      hasBillingContinuityHold(tx, f.scope.organizationId)
    )
  ).toBe(true);
});
it('does not release collection after a canceled agreement until the trusted exclusive-biller verifier accepts', async () => {
  const f = await confirmed(),
    p = proof(f.request),
    digest = existingBillingDigest(p),
    verify = vi.fn(async () => false);
  await expect(
    db.transaction((tx) => applyExistingBillerHandover(tx, p, digest, verify))
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(
    await db.transaction((tx) =>
      hasBillingContinuityHold(tx, f.scope.organizationId)
    )
  ).toBe(true);
});
it('releases only the reviewed agreement, replays exactly, and makes no charge or grant', async () => {
  const f = await confirmed(),
    p = proof(f.request),
    digest = existingBillingDigest(p),
    verify = vi.fn(async () => true);
  expect(
    await db.transaction((tx) =>
      applyExistingBillerHandover(tx, p, digest, verify)
    )
  ).toEqual({ replay: false, digest });
  expect(
    await db.transaction((tx) =>
      applyExistingBillerHandover(tx, p, digest, verify)
    )
  ).toEqual({ replay: true, digest });
  expect(verify).toHaveBeenCalledOnce();
  expect(
    await db.transaction((tx) =>
      hasBillingContinuityHold(tx, f.scope.organizationId)
    )
  ).toBe(false);
  expect(
    (
      await db
        .select()
        .from(saasFinitePlanAccess)
        .where(eq(saasFinitePlanAccess.organizationId, f.scope.organizationId))
        .limit(1)
    )[0]?.state
  ).toBe('staged');
});
it.each([
  'stale',
  'future',
  'expired',
  'receipt',
  'digest',
  'foreign',
] as const)(
  'refuses %s handover evidence and preserves the hold',
  async (kind) => {
    const f = await confirmed(),
      p = proof(f.request);
    if (kind === 'stale')
      p.observedAt = new Date(Date.now() - 600000).toISOString();
    if (kind === 'future')
      p.observedAt = new Date(Date.now() + 30000).toISOString();
    if (kind === 'expired')
      p.expiresAt = new Date(Date.now() - 1).toISOString();
    if (kind === 'receipt') p.cancellationEvidenceSha256 = 'd'.repeat(64);
    if (kind === 'foreign') p.request.userId = crypto.randomUUID();
    await expect(
      db.transaction((tx) =>
        applyExistingBillerHandover(
          tx,
          p,
          kind === 'digest' ? 'd'.repeat(64) : existingBillingDigest(p),
          async () => true
        )
      )
    ).rejects.toBeDefined();
    expect(
      await db.transaction((tx) =>
        hasBillingContinuityHold(tx, f.scope.organizationId)
      )
    ).toBe(true);
  }
);
it('refuses unconfirmed cancellation even with otherwise acceptable handover facts', async () => {
  const f = await fixture(),
    r = await db.transaction((tx) =>
      reserveExistingCancellation(tx, f.scope, crypto.randomUUID())
    ),
    p = proof(r.request);
  await expect(
    db.transaction((tx) =>
      applyExistingBillerHandover(
        tx,
        p,
        existingBillingDigest(p),
        async () => true
      )
    )
  ).rejects.toBeDefined();
});
it('refuses a foreign scope before calling the remote adapter', async () => {
  const f = await fixture();
  await expect(
    cancelExistingMembership(
      db,
      { ...f.scope, userId: crypto.randomUUID() },
      crypto.randomUUID(),
      f.adapter
    )
  ).rejects.toBeDefined();
  expect(f.adapter.cancel).not.toHaveBeenCalled();
});
it('refuses cancellation and handover for a blocked owner without clearing the billing hold', async () => {
  const f = await confirmed(),
    p = proof(f.request);
  await blockUserWrites(db, f.scope.userId);
  await expect(
    cancelExistingMembership(db, f.scope, crypto.randomUUID(), f.adapter)
  ).rejects.toBeDefined();
  await expect(
    db.transaction((tx) =>
      applyExistingBillerHandover(
        tx,
        p,
        existingBillingDigest(p),
        async () => true
      )
    )
  ).rejects.toBeDefined();
  expect(
    await db.transaction((tx) =>
      hasBillingContinuityHold(tx, f.scope.organizationId)
    )
  ).toBe(true);
});
it('rejects SQL intent ownership reassignment and confirmation rollback', async () => {
  const f = await confirmed();
  await expect(
    db
      .update(saasExistingCancellations)
      .set({ state: 'pending' })
      .where(eq(saasExistingCancellations.id, f.request.id))
  ).rejects.toBeDefined();
  await expect(
    db
      .update(saasExistingCancellations)
      .set({ organizationId: crypto.randomUUID() })
      .where(eq(saasExistingCancellations.id, f.request.id))
  ).rejects.toBeDefined();
  expect(
    await db
      .select()
      .from(saasBillingContinuity)
      .where(
        and(
          eq(saasBillingContinuity.id, f.request.continuityId),
          eq(saasBillingContinuity.state, 'held')
        )
      )
      .limit(1)
  ).toHaveLength(1);
});
it('exports only owned cancellation evidence and detaches identity during erasure without erasing confirmation or collection ownership', async () => {
  const f = await confirmed(),
    foreign = await fixture();
  const before = await exportFiniteAccess(f.scope.userId);
  expect(before.existingCancellations).toHaveLength(1);
  expect(before.existingCancellations[0]).toMatchObject({
    id: f.request.id,
    continuity_id: f.request.continuityId,
    state: 'confirmed',
    response_sha256: responseEvidence,
  });
  expect(
    (await exportFiniteAccess(foreign.scope.userId)).existingCancellations
  ).toEqual([]);
  await blockUserWrites(db, f.scope.userId);
  await eraseFiniteAccessIdentity(f.scope.userId);
  expect(
    (await exportFiniteAccess(f.scope.userId)).existingCancellations
  ).toEqual([]);
  const [retained] = await db
    .select()
    .from(saasExistingCancellations)
    .where(eq(saasExistingCancellations.id, f.request.id))
    .limit(1);
  expect(retained).toMatchObject({
    id: f.request.id,
    userId: null,
    state: 'confirmed',
    responseSha256: responseEvidence,
    continuityId: f.request.continuityId,
    organizationId: f.scope.organizationId,
  });
  expect(
    await db.transaction((tx) =>
      hasBillingContinuityHold(tx, f.scope.organizationId)
    )
  ).toBe(true);
});

it('requires the displayed account and a live matching browser before reserving or observing cancellation', async () => {
  const f = await fixture(),
    other = await fixture(),
    sid = crypto.randomUUID(),
    requestId = crypto.randomUUID();
  await db.insert(session).values({
    id: sid,
    userId: f.scope.userId,
    token: crypto.randomUUID(),
    expiresAt: new Date(Date.now() + 3600000),
    activeOrganizationId: other.scope.organizationId,
  });
  const run = (
    account = f.scope.organizationId,
    browserId = sid,
    actor = sid
  ) =>
    cancelExistingMembershipFromBrowser(
      db,
      f.scope,
      { account, browserId, requestId },
      actor,
      f.adapter
    );
  await expect(run()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(f.adapter.cancel).not.toHaveBeenCalled();
  expect(f.adapter.observe).not.toHaveBeenCalled();
  await db
    .update(session)
    .set({ activeOrganizationId: f.scope.organizationId })
    .where(eq(session.id, sid));
  await expect(run(other.scope.organizationId)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(run(undefined, crypto.randomUUID())).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(run(undefined, '', '')).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  expect(
    await db
      .select()
      .from(saasExistingCancellations)
      .where(eq(saasExistingCancellations.id, requestId))
      .limit(1)
  ).toEqual([]);
  expect(f.adapter.cancel).not.toHaveBeenCalled();
  f.adapter.cancel.mockRejectedValueOnce(new Error('uncertain'));
  await expect(run()).resolves.toEqual({ id: requestId, state: 'pending' });
  await db
    .update(session)
    .set({ expiresAt: new Date(Date.now() - 10000) })
    .where(eq(session.id, sid));
  await expect(run()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await db.delete(session).where(eq(session.id, sid));
  await expect(run()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(f.adapter.cancel).toHaveBeenCalledTimes(1);
  expect(f.adapter.observe).not.toHaveBeenCalled();
  const next = crypto.randomUUID();
  await db.insert(session).values({
    id: next,
    userId: f.scope.userId,
    token: crypto.randomUUID(),
    expiresAt: new Date(Date.now() + 3600000),
  });
  await expect(run(undefined, sid, next)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(run(undefined, next, next)).resolves.toEqual({
    id: requestId,
    state: 'confirmed',
  });
  expect(f.adapter.observe).toHaveBeenCalledTimes(1);
  expect(f.adapter.cancel).toHaveBeenCalledTimes(1);
});
