import { billingHistory } from '../lib/billing-history';
import { walletEntries, walletPage } from '../lib/wallet-history';
import { saasSubscriptionCheckouts as checks } from '../schema/subscriptions';
import { saasTokenTransactions as ledger } from '../schema/subscriptions';
import { eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { expect, it, vi } from 'vitest';

import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import * as schema from '@/server/db/schema';
import { session, user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const authorize = vi.hoisted(() => vi.fn());
vi.mock('../deps', () => ({
  getSubscriptionsDeps: () => ({
    resolveOrgId: async (id: string) => id,
    authorizeWalletHistory: authorize,
  }),
}));

it('pages exact timestamps and hides raw metadata, stale scopes and held accounts', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Isolated test DB only');
  const client = createPostgresClient(url.href, { max: 3, onnotice: () => {} });
  const db = drizzle(client, { schema });
  const uid = crypto.randomUUID(),
    orgId = crypto.randomUUID(),
    other = crypto.randomUUID();
  const ids = Array.from({ length: 5 }, () => crypto.randomUUID()).sort();
  const ctx = {
    db,
    headers: new Headers(),
    session: { user: { id: uid }, session: { id: crypto.randomUUID() } },
    activeOrganizationId: orgId,
  };
  try {
    await db.insert(user).values({
      id: uid,
      name: 'Synthetic',
      email: uid + '@example.test',
      ...nativeUserLifecycleFields(false),
    });
    await db.insert(session).values({
      id: ctx.session.session.id,
      userId: uid,
      token: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 3600000),
    });
    await db
      .insert(organization)
      .values(
        [orgId, other].map((id) => ({ id, name: 'Synthetic', slug: id }))
      );
    await db.insert(member).values({
      id: crypto.randomUUID(),
      userId: uid,
      organizationId: orgId,
      role: 'owner',
    });
    await db.insert(ledger).values(
      ids.map((id, i) => ({
        id,
        organizationId: i === 4 ? other : orgId,
        reason: i === 0 ? 'purchase' : 'private note',
        metadata: { paymentReference: 'sensitive' },
        amount: i === 0 ? 10 : -1,
        balanceAfter: 10 - i,
        createdAt: sql`'2026-01-01 10:00:00.000123'::timestamp`,
      }))
    );
    await db
      .update(ledger)
      .set({ createdAt: sql`'2026-01-01 10:00:00.000456'::timestamp` })
      .where(eq(ledger.id, String(ids[0])));
    await expect(
      walletEntries(ctx, { limit: 2, account: other })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      walletEntries(
        { ...ctx, session: { user: ctx.session.user } },
        { limit: 2 }
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const first = await walletEntries(ctx, { limit: 2, account: orgId });
    const rest = await walletEntries(ctx, {
      limit: 2,
      before: first.at(-1)?.id,
    });
    expect([...first, ...rest].map((r) => r.id)).toEqual([
      ids[0],
      ids[3],
      ids[2],
      ids[1],
    ]);
    expect(first.map((r) => r.reason)).toEqual(['purchase', 'spent']);
    expect(JSON.stringify([...first, ...rest])).not.toMatch(
      /sensitive|private note|metadata|organizationId/
    );
    expect(walletPage.safeParse({ before: 'malformed' }).success).toBe(false);
    await expect(
      walletEntries(ctx, { limit: 1, before: ids[4] })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      walletEntries({ ...ctx, activeOrganizationId: other }, { limit: 1 })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      walletEntries(
        { ...ctx, headers: new Headers({ 'x-api-key': 'synthetic' }) },
        { limit: 1 }
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const checkoutIds = Array.from({ length: 9 }, () =>
      crypto.randomUUID()
    ).sort();
    await db.insert(checks).values(
      checkoutIds.map((id, i) => ({
        id,
        organizationId: i === 8 ? other : orgId,
        userId: i === 7 ? crypto.randomUUID() : uid,
        kind: 'subscription',
        planId: 'private note',
        interval: 'monthly',
        providerId: 'synthetic',
        providerReference: 'sensitive:' + id,
        checkoutUrl: 'https://example.invalid/private',
        status: 'failed',
        paymentStatus: 'failed',
        expectedAllowance: 1,
        createdAt: sql`'2026-01-01 10:00:00.000789'::timestamp`,
      }))
    );
    const page = await billingHistory(ctx, { account: orgId });
    expect(page.items.map((row) => row.id)).toEqual(
      checkoutIds.slice(1, 7).reverse()
    );
    expect(page.next).toBe(checkoutIds[1]);
    expect(JSON.stringify(page)).not.toMatch(
      /sensitive|example.invalid|private note|provider|userId|organizationId/
    );
    const last = await billingHistory(ctx, {
      account: orgId,
      before: page.next ?? undefined,
    });
    expect(last.items.map((row) => row.id)).toEqual([checkoutIds[0]]);
    expect(last.next).toBeNull();
    for (const before of checkoutIds.slice(7))
      await expect(
        billingHistory(ctx, { account: orgId, before })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await db
      .update(session)
      .set({ activeOrganizationId: other })
      .where(eq(session.id, ctx.session.session.id));
    await expect(billingHistory(ctx, { account: orgId })).rejects.toMatchObject(
      { code: 'FORBIDDEN' }
    );
    await expect(walletEntries(ctx, { limit: 2 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await db
      .update(session)
      .set({ activeOrganizationId: orgId })
      .where(eq(session.id, ctx.session.session.id));
    authorize.mockRejectedValueOnce(Error('held'));
    await expect(billingHistory(ctx, { account: orgId })).rejects.toThrow(
      'held'
    );
    authorize.mockRejectedValueOnce(Error('held'));
    await expect(walletEntries(ctx, { limit: 2 })).rejects.toThrow('held');
    await db
      .update(member)
      .set({ role: 'member' })
      .where(eq(member.userId, uid));
    await expect(walletEntries(ctx, { limit: 1 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await db
      .update(member)
      .set({ role: 'owner' })
      .where(eq(member.userId, uid));
    await blockUserWrites(db, uid);
    await expect(walletEntries(ctx, { limit: 1 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  } finally {
    await db
      .delete(organization)
      .where(inArray(organization.id, [orgId, other]));
    await db.delete(user).where(eq(user.id, uid));
    await db.delete(userWriteFences).where(eq(userWriteFences.userId, uid));
    await client.end();
  }
});
