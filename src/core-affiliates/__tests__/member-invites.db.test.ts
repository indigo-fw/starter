import { reviewInvites } from '../lib/invite-review';
import {
  type InviteSettlement,
  inviteAccess,
  reconcileInvites,
  settleInvite,
} from '../lib/invite-rewards';
import {
  claimInvite,
  inviteOverview,
  issueInvite,
  registerMemberInvites,
} from '../lib/member-invites';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { expect, it } from 'vitest';

import { saasUserAcquisitions } from '@/core-affiliates/schema/attributions';
import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import { runGuard } from '@/core/lib/module/module-hooks';
import { Role } from '@/core/policy';
import * as schema from '@/server/db/schema';
import { session, user } from '@/server/db/schema/auth';
import { organization } from '@/server/db/schema/organization';

it('keeps signup attribution immutable and settlement atomic across rotation, retries, cap, refunds and erasure', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Disposable local database required');
  const client = createPostgresClient(url.toString(), {
    max: 5,
    onnotice: () => {},
  });
  const db = drizzle(client, { schema });
  const rules = {
    freeDays: 14,
    freeTokens: 500,
    friendTokens: 500,
    paidTokens: 1000,
    monthlyCap: 2,
    minimumCents: 500,
  };
  let enabled = () => true;
  const release = registerMemberInvites(db, rules, () => enabled());
  const users: string[] = [];
  async function instant() {
    const [row] = await db.execute<{ millis: number }>(
      sql`SELECT floor(extract(epoch FROM clock_timestamp())*1000)::double precision AS millis LIMIT 1`
    );
    if (!row) throw Error('Missing DB clock');
    return row.millis;
  }
  async function create(anonymous = false, ago = 0) {
    const id = crypto.randomUUID();
    await db.insert(user).values({
      id,
      name: 'Synthetic',
      email: id + '@example.test',
      ...nativeUserLifecycleFields(anonymous, (await instant()) - ago),
    });
    users.push(id);
    await db.insert(organization).values({ id, slug: id, name: 'Test only' });
    return id;
  }
  try {
    const owner = await create(),
      other = await create(),
      guest = await create(true);
    const browser = {
      sessionId: crypto.randomUUID(),
      activeOrganizationId: null,
    };
    await db.insert(session).values({
      id: browser.sessionId,
      userId: owner,
      token: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 3600000),
    });
    const [first, same] = await Promise.all([
      issueInvite(db, owner, null),
      issueInvite(db, owner, null),
    ]);
    expect(first).toBe(same);
    expect(await issueInvite(db, owner, null, browser)).toBe(first);
    expect((await inviteOverview(db, owner, browser))?.code).toBe(first);
    await expect(claimInvite(db, other, first, browser)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    // Deterministically expire the caller inside the pending write.
    await client`CREATE FUNCTION fixture_expire_invite() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE "session" SET expires_at = '2000-01-01' WHERE user_id = NEW.owner_id;
        RETURN NEW;
      END $$`;
    await client`CREATE TRIGGER fixture_expire_invite AFTER UPDATE ON saas_member_invites FOR EACH ROW EXECUTE FUNCTION fixture_expire_invite()`;
    try {
      await expect(
        issueInvite(db, owner, first, browser)
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await issueInvite(db, owner, null, browser)).toBe(first);
    } finally {
      await client`DROP TRIGGER fixture_expire_invite ON saas_member_invites`;
      await client`DROP FUNCTION fixture_expire_invite()`;
    }
    await db.delete(session).where(eq(session.id, browser.sessionId));
    await expect(inviteOverview(db, owner, browser)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(issueInvite(db, owner, first, browser)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(await inviteOverview(db, owner)).toMatchObject({
      owner,
      code: first,
    });
    let reads = 0;
    enabled = () => ++reads === 1;
    await expect(issueInvite(db, owner, null)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    reads = 0;
    await expect(issueInvite(db, owner, first)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    reads = 0;
    expect(await inviteOverview(db, owner)).toBeNull();
    enabled = () => true;
    expect(await issueInvite(db, owner, null)).toBe(first);
    expect(await claimInvite(db, guest, first)).toEqual({ pending: true });
    await expect(issueInvite(db, guest, null)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const alternate = await issueInvite(db, other, null);
    const friend = await create();
    await expect(
      claimInvite(db, friend, first, {
        ...browser,
        sessionId: crypto.randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await inviteOverview(db, owner))?.totals.joined).toBe(0);
    const friendBrowser = { ...browser, sessionId: crypto.randomUUID() };
    await db.insert(session).values({
      id: friendBrowser.sessionId,
      userId: friend,
      token: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 3600000),
    });
    await client`CREATE FUNCTION fixture_expire_claim() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE "session" SET expires_at = '2000-01-01' WHERE user_id = NEW.friend_id;
        RETURN NEW;
      END $$`;
    await client`CREATE TRIGGER fixture_expire_claim AFTER INSERT ON saas_invite_claims FOR EACH ROW EXECUTE FUNCTION fixture_expire_claim()`;
    try {
      await expect(
        claimInvite(db, friend, first, friendBrowser)
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect((await inviteOverview(db, owner))?.totals.joined).toBe(0);
      expect(
        await db
          .select()
          .from(saasUserAcquisitions)
          .where(eq(saasUserAcquisitions.userId, friend))
          .limit(1)
      ).toEqual([]);
    } finally {
      await client`DROP TRIGGER fixture_expire_claim ON saas_invite_claims`;
      await client`DROP FUNCTION fixture_expire_claim()`;
    }
    await claimInvite(db, friend, first, friendBrowser);
    await claimInvite(db, friend, alternate);
    const current = await issueInvite(db, owner, first);
    await expect(issueInvite(db, owner, first)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await claimInvite(db, await create(), first);
    await claimInvite(db, owner, current);
    await claimInvite(db, await create(false, 3700000), current);
    const partner = await create();
    await db
      .insert(saasUserAcquisitions)
      .values({ userId: partner, refCode: 'paid' });
    await claimInvite(db, partner, current);
    expect((await inviteOverview(db, owner))?.totals?.joined).toBe(1);
    expect((await inviteOverview(db, other))?.totals?.joined).toBe(0);
    const friend2 = await create(),
      friend3 = await create();
    // A visit from a search result before the invitation costs neither member the reward.
    await db.insert(saasUserAcquisitions).values({
      userId: friend2,
      utmSource: 'search',
      utmCampaign: 'winter',
      extra: { referrer: 'https://search.example' },
    });
    for (const target of [friend2, friend3])
      await claimInvite(db, target, current);
    const paidAt = new Date(await instant());
    let refund = false;
    const adapter: InviteSettlement = {
      account: async (_, id) => id,
      payment: async (_, a) => ({
        key: a.userId,
        amountCents: 600,
        currency: 'usd',
        paidAt,
        refunded: refund,
      }),
      paid: async () => false,
      apply: async (tx, a, n, _, reverse) => {
        await tx
          .update(organization)
          .set({ name: String(reverse ? -n : n) })
          .where(eq(organization.id, a.organizationId));
      },
    };
    const staff = await create(),
      sid = crypto.randomUUID();
    await db.update(user).set({ role: Role.ADMIN }).where(eq(user.id, staff));
    await db.insert(session).values({
      id: sid,
      token: crypto.randomUUID(),
      userId: staff,
      expiresAt: new Date(Date.now() + 3600000),
    });
    const actor = {
      session: { id: sid },
      user: { id: staff, role: Role.ADMIN },
    };
    const check = (
      headers = new Headers(),
      reader: Pick<InviteSettlement, 'account' | 'payment'> = adapter
    ) => reviewInvites({ db, headers, session: actor }, { page: 1 }, reader);
    await expect(
      check(new Headers({ 'x-api-key': 'fixture' }))
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const wait = await check(new Headers(), {
      ...adapter,
      payment: async () => null,
    });
    expect(wait?.rows.map((r) => r.state)).toEqual([
      'waiting',
      'waiting',
      'waiting',
    ]);
    const pending = await check();
    expect(pending?.rows.map((r) => r.state)).toEqual([
      'pending',
      'pending',
      'pending',
    ]);
    expect(pending?.rows[0]).toEqual({
      reference: expect.stringMatching(/^[a-f0-9]{16}$/),
      day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      state: 'pending',
    });
    for (const id of [owner, friend, friend2, friend3])
      expect(JSON.stringify(pending)).not.toContain(id);
    expect((await inviteOverview(db, owner))?.totals.rewarded).toBe(0);
    await db
      .update(saasUserAcquisitions)
      .set({ refCode: 'conflicting-partner' })
      .where(eq(saasUserAcquisitions.userId, friend));
    await expect(settleInvite(db, friend, adapter)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(
      (await check())?.rows.filter((r) => r.state === 'attribution')
    ).toHaveLength(1);
    expect((await inviteOverview(db, owner))?.totals.rewarded).toBe(0);
    await db
      .update(saasUserAcquisitions)
      .set({ refCode: null })
      .where(eq(saasUserAcquisitions.userId, friend));
    await db.execute(
      sql`UPDATE saas_invite_claims SET claimed_at=clock_timestamp()-interval '2 hours' WHERE friend_id=${friend}`
    );
    await expect(settleInvite(db, friend, adapter)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    await db.execute(
      sql`UPDATE saas_invite_claims SET claimed_at=${paidAt.toISOString()}::timestamptz WHERE friend_id=${friend}`
    );
    await expect(
      settleInvite(db, friend, {
        ...adapter,
        apply: async (tx, a, ...rest) => {
          if (a.userId === friend) throw Error('wallet unavailable');
          await adapter.apply(tx, a, ...rest);
        },
      })
    ).rejects.toThrow('wallet unavailable');
    expect(
      (
        await db
          .select()
          .from(organization)
          .where(eq(organization.id, owner))
          .limit(1)
      )[0]?.name
    ).toBe('Test only');
    expect(
      await db.transaction((tx) =>
        inviteAccess(tx, { userId: owner, organizationId: owner })
      )
    ).toBe(false);
    expect(
      (
        await Promise.all([
          settleInvite(db, friend, adapter),
          settleInvite(db, friend, adapter),
        ])
      ).sort()
    ).toEqual(['duplicate', 'free']);
    expect(
      await db.transaction((tx) =>
        inviteAccess(tx, { userId: owner, organizationId: owner })
      )
    ).toBe(true);
    expect(
      await db.transaction((tx) =>
        inviteAccess(tx, { userId: other, organizationId: owner })
      )
    ).toBe(false);
    expect(
      await settleInvite(db, friend2, { ...adapter, paid: async () => true })
    ).toBe('paid');
    expect(await settleInvite(db, friend3, adapter)).toBe('capped');
    expect(
      (
        await db
          .select()
          .from(organization)
          .where(eq(organization.id, friend3))
          .limit(1)
      )[0]?.name
    ).toBe('500');
    expect((await inviteOverview(db, owner))?.totals).toEqual({
      joined: 3,
      rewarded: 2,
      tokens: 1500,
      days: 14,
    });
    expect((await check())?.rows.map((r) => r.state)).toEqual([
      'recorded',
      'recorded',
      'recorded',
    ]);
    refund = true;
    expect((await check())?.rows.map((r) => r.state)).toEqual([
      'refund',
      'refund',
      'refund',
    ]);
    await db
      .update(saasUserAcquisitions)
      .set({ utmSource: 'other' })
      .where(eq(saasUserAcquisitions.userId, friend));
    await expect(settleInvite(db, friend, adapter)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect((await inviteOverview(db, owner))?.totals.rewarded).toBe(2);
    await db
      .update(saasUserAcquisitions)
      .set({ utmSource: 'member-invite' })
      .where(eq(saasUserAcquisitions.userId, friend));
    expect(await settleInvite(db, friend, adapter)).toBe('reversed');
    expect(await settleInvite(db, friend, adapter)).toBe('reversed');
    expect((await inviteOverview(db, owner))?.totals).toEqual({
      joined: 3,
      rewarded: 1,
      tokens: 1000,
      days: 14,
    });
    const bundle: Record<string, unknown> = {};
    await runGuard('user.export', owner, bundle);
    expect(JSON.stringify(bundle.memberInvites)).not.toContain(friend);
    expect(bundle.memberInvites).toMatchObject({
      outbound: { code: current },
      totals: { joined: 3 },
    });
    expect(
      (await check())?.rows.filter((r) => r.state === 'reversed')
    ).toHaveLength(1);
    await blockUserWrites(db, owner);
    expect((await check())?.rows.map((r) => r.state)).toEqual([
      'account',
      'account',
      'account',
    ]);
    await db.delete(session).where(eq(session.id, sid));
    await expect(check()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(inviteOverview(db, owner)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(issueInvite(db, owner, current)).rejects.toThrow();
    await expect(settleInvite(db, friend2, adapter)).rejects.toThrow();
    expect((await reconcileInvites(db, adapter)).held).toBeGreaterThanOrEqual(
      2
    );
    await runGuard('user.anonymize.prepare', owner);
    expect(await settleInvite(db, friend2, adapter)).toBe('missing');
  } finally {
    release();
    for (const id of users) {
      await db
        .delete(saasUserAcquisitions)
        .where(eq(saasUserAcquisitions.userId, id));
      await db.delete(organization).where(eq(organization.id, id));
      await db.delete(user).where(eq(user.id, id));
    }
    await client.end({ timeout: 5 });
  }
});
