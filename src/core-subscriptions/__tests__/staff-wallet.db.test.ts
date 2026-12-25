import {
  adjustWallet,
  reviewStaffWallet,
  staffCredit,
  staffDebit,
} from '../lib/staff-wallet';
import {
  saasTokenBalances as balances,
  saasTokenTransactions as ledger,
} from '../schema/subscriptions';
import { eq, inArray } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';

import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { registerHook } from '@/core/lib/module/module-hooks';
import { Role } from '@/core/policy';
import { db } from '@/server/db';
import { cmsAuditLog } from '@/server/db/schema/audit';
import { session, user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const mocks = vi.hoisted(() => ({ notify: vi.fn(), history: vi.fn() }));
vi.mock('../deps', () => ({
  getSubscriptionsDeps: () => ({
    authorizeWalletHistory: mocks.history,
    broadcastEvent: mocks.notify,
  }),
}));

it('rejects missing receipts, hidden fields, zero amounts and blank or multiline notes', () => {
  const valid = {
    organizationId: crypto.randomUUID(),
    amount: 10,
    expectedRevision: 'a'.repeat(64),
    browserId: 'shown',
    reason: 'ticket',
    requestId: crypto.randomUUID(),
  };
  for (const invalid of [
    { expectedRevision: undefined },
    { expectedRevision: 'bad' },
    { requestId: undefined },
    { browserId: '' },
    { amount: 0 },
    { amount: 1.5 },
    { reason: ' ' },
    { reason: 'one\ntwo' },
    { actor: crypto.randomUUID() },
  ]) {
    expect(staffDebit.safeParse({ ...valid, ...invalid }).success).toBe(false);
    expect(staffCredit.safeParse({ ...valid, ...invalid }).success).toBe(false);
  }
  expect(staffDebit.safeParse({ ...valid, bucket: 'plan' }).success).toBe(
    false
  );
  expect(staffCredit.parse(valid).bucket).toBe('purchased');
});
it('serializes staff adjustments, audits once and holds mismatched or blocked receipts', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    url.hostname !== '127.0.0.1' ||
    url.port !== '51886' ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Disposable wallet database required');
  const actor = crypto.randomUUID(),
    second = crypto.randomUUID(),
    owner = crypto.randomUUID(),
    org = crypto.randomUUID(),
    other = crypto.randomUUID(),
    browserId = crypto.randomUUID(),
    secondId = crypto.randomUUID();
  const ctx = {
    db,
    headers: new Headers(),
    session: {
      user: { id: actor, role: Role.ADMIN },
      session: { id: browserId },
    },
  };
  const base = {
    organizationId: org,
    expectedRevision: '',
    browserId,
    amount: 10,
    reason: 'legacy_import',
    requestId: crypto.randomUUID(),
  };
  const snapshot = async () =>
    db.select().from(balances).where(eq(balances.organizationId, org)).limit(1);
  const conflict = { code: 'CONFLICT' },
    denied = { code: 'FORBIDDEN' };
  try {
    await db.insert(user).values(
      [actor, second, owner].map((id) => ({
        id,
        name: 'Synthetic',
        email: id + '@example.invalid',
        role: id === owner ? Role.USER : Role.ADMIN,
        ...nativeUserLifecycleFields(false),
      }))
    );
    await db.insert(session).values(
      [actor, second].map((userId) => ({
        id: userId === actor ? browserId : secondId,
        userId,
        token: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 3600000),
      }))
    );
    await db
      .insert(organization)
      .values(
        [org, other].map((id) => ({ id, slug: id, name: 'Test organization' }))
      );
    await db.insert(member).values(
      [org, other].map((organizationId) => ({
        id: crypto.randomUUID(),
        organizationId,
        userId: owner,
        role: 'owner',
      }))
    );
    const read = () => reviewStaffWallet(ctx, { organizationId: org });
    const firstRead = await read();
    expect(firstRead).toMatchObject({
      name: 'Test organization',
      purchased: 0,
      plan: 0,
      browserId,
      adjustments: [],
    });
    expect(JSON.stringify(firstRead)).not.toContain(owner);
    base.expectedRevision = firstRead.revision;
    const credit = staffCredit.parse(base),
      debit = staffDebit.parse({
        ...base,
        amount: 6,
        requestId: crypto.randomUUID(),
      });
    await expect(
      adjustWallet(ctx, { ...credit, browserId: secondId })
    ).rejects.toMatchObject(denied);
    await expect(
      adjustWallet(
        { ...ctx, headers: new Headers({ 'x-api-key': 'synthetic' }) },
        credit
      )
    ).rejects.toMatchObject(denied);
    const held = registerHook('subscriptions.tokens.authorize', () => {
      throw Error('held');
    });
    try {
      await expect(adjustWallet(ctx, credit)).rejects.toThrow('held');
    } finally {
      held();
    }
    expect(await snapshot()).toEqual([]);
    const run = async (input: typeof credit | typeof debit) =>
      Promise.all(Array.from({ length: 4 }, () => adjustWallet(ctx, input)));
    for (const [input, balance] of [
      [credit, 10],
      [debit, 4],
    ] as const) {
      if (input === debit) {
        await expect(adjustWallet(ctx, debit)).rejects.toMatchObject(conflict);
        const next = await read();
        expect(next).toMatchObject({
          purchased: 10,
          plan: 0,
          adjustments: [{ id: credit.requestId, amount: 10 }],
        });
        debit.expectedRevision = next.revision;
      }
      const results = await run(input);
      expect(results.filter((x) => !x.replayed)).toHaveLength(1);
      expect(results.every((x) => x.balance === balance)).toBe(true);
    }
    expect(await adjustWallet(ctx, credit)).toEqual({
      balance: 10,
      replayed: true,
    });
    for (const change of [
      { expectedRevision: debit.expectedRevision },
      { amount: 11 },
      { reason: 'different' },
      { bucket: 'plan' as const },
      { organizationId: other },
    ])
      await expect(
        adjustWallet(ctx, { ...credit, ...change })
      ).rejects.toMatchObject(conflict);
    await expect(
      adjustWallet(ctx, staffDebit.parse(base))
    ).rejects.toMatchObject(conflict);
    await expect(
      adjustWallet(
        {
          ...ctx,
          session: {
            user: { id: second, role: Role.ADMIN },
            session: { id: secondId },
          },
        },
        { ...credit, browserId: secondId }
      )
    ).rejects.toMatchObject(conflict);
    await expect(
      adjustWallet(ctx, {
        ...debit,
        expectedRevision: (await read()).revision,
        requestId: crypto.randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    mocks.history.mockRejectedValueOnce(Error('unproven'));
    await expect(adjustWallet(ctx, credit)).rejects.toThrow('unproven');
    const original = await db
      .select()
      .from(cmsAuditLog)
      .where(eq(cmsAuditLog.id, credit.requestId))
      .limit(1);
    expect(original[0]?.metadata).toMatchObject({
      amount: 10,
      bucket: 'purchased',
      reason: 'legacy_import',
    });
    const recover = () =>
      reviewStaffWallet(ctx, {
        organizationId: org,
        requestId: credit.requestId,
      });
    expect((await recover()).recordedRequest).toBe(credit.requestId);
    expect(
      (
        await reviewStaffWallet(
          {
            ...ctx,
            session: {
              user: { id: second, role: Role.ADMIN },
              session: { id: secondId },
            },
          },
          { organizationId: org, requestId: credit.requestId }
        )
      ).recordedRequest
    ).toBeNull();
    expect(
      (
        await reviewStaffWallet(ctx, {
          organizationId: other,
          requestId: credit.requestId,
        })
      ).recordedRequest
    ).toBeNull();
    await db.delete(cmsAuditLog).where(eq(cmsAuditLog.id, credit.requestId));
    expect((await recover()).recordedRequest).toBeNull();
    await expect(adjustWallet(ctx, credit)).rejects.toMatchObject(conflict);
    await db.insert(cmsAuditLog).values(original);
    const ready = await read();
    expect(ready).toMatchObject({ purchased: 4, plan: 0 });
    expect(ready.adjustments).toHaveLength(2);
    expect(JSON.stringify(ready)).not.toContain(base.reason);
    const during = registerHook(
      'subscriptions.tokens.authorize',
      async (_id, _op, tx) => {
        await tx
          .update(session)
          .set({ expiresAt: new Date(Date.now() - 10000) })
          .where(eq(session.id, browserId));
      }
    );
    try {
      await expect(
        adjustWallet(ctx, {
          ...credit,
          expectedRevision: ready.revision,
          requestId: crypto.randomUUID(),
        })
      ).rejects.toMatchObject(denied);
    } finally {
      during();
    }
    expect(await adjustWallet(ctx, credit)).toEqual({
      balance: 10,
      replayed: true,
    });
    await db
      .update(member)
      .set({ userId: second })
      .where(eq(member.organizationId, org));
    await expect(adjustWallet(ctx, credit)).rejects.toMatchObject(conflict);
    await db
      .update(member)
      .set({ userId: owner, id: crypto.randomUUID() })
      .where(eq(member.organizationId, org));
    await expect(adjustWallet(ctx, credit)).rejects.toMatchObject(conflict);
    await expect(
      adjustWallet(ctx, {
        ...credit,
        requestId: crypto.randomUUID(),
        expectedRevision: ready.revision,
      })
    ).rejects.toMatchObject(conflict);
    expect((await recover()).recordedRequest).toBeNull();
    await blockUserWrites(db, owner);
    await expect(read()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(adjustWallet(ctx, credit)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    await expect(
      adjustWallet(ctx, {
        ...credit,
        expectedRevision: ready.revision,
        requestId: crypto.randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await snapshot()).toMatchObject([
      { balance: 4, lifetimeAdded: 10, lifetimeUsed: 6 },
    ]);
    const entries = await db
      .select()
      .from(ledger)
      .where(eq(ledger.organizationId, org))
      .limit(4);
    expect(entries).toHaveLength(2);
    expect(entries.every((row) => row.reason === 'staff_adjustment')).toBe(
      true
    );
    expect(JSON.stringify(entries)).not.toContain('legacy_import');
    expect(
      await db
        .select()
        .from(cmsAuditLog)
        .where(eq(cmsAuditLog.userId, actor))
        .limit(4)
    ).toHaveLength(2);
    expect(mocks.notify).toHaveBeenCalledTimes(2);
  } finally {
    await db
      .delete(cmsAuditLog)
      .where(inArray(cmsAuditLog.userId, [actor, second]));
    await db.delete(organization).where(inArray(organization.id, [org, other]));
    await db.delete(user).where(inArray(user.id, [actor, second, owner]));
    await db
      .delete(userWriteFences)
      .where(inArray(userWriteFences.userId, [actor, second, owner]));
  }
});
