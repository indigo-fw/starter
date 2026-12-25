import { registerAcquisitionPrivacy } from '../lib/acquisition-privacy';
import {
  captureReferral,
  recordConversion,
  recordRefund,
} from '../lib/affiliates';
import { captureAttribution } from '../lib/attribution';
import {
  saasAffiliateEvents,
  saasAffiliates,
  saasReferrals,
} from '../schema/affiliates';
import { saasUserAcquisitions } from '../schema/attributions';
import { eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { expect, it, vi } from 'vitest';

import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import { runGuard } from '@/core/lib/module/module-hooks';
import * as schema from '@/server/db/schema';
import { user } from '@/server/db/schema/auth';

const state = vi.hoisted(() => ({
  db: undefined as typeof import('@/server/db').db | undefined,
}));
vi.mock('@/server/db', () => ({
  get db() {
    if (!state.db) throw Error('Missing fixture');
    return state.db;
  },
}));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ error: vi.fn() }),
}));
it('serializes acquisition, activation, cumulatives and pre-purchase refund evidence with rollback on error', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Disposable local database required');
  const client = createPostgresClient(url.toString(), { max: 6 });
  const db = drizzle(client, { schema });
  state.db = db;
  const dispose = registerAcquisitionPrivacy(db);
  const exported = async (owner: string) => {
    const bundle: Record<string, unknown> = {};
    await runGuard('user.export', owner, bundle);
    return bundle.affiliateAcquisition;
  };
  const partner = crypto.randomUUID(),
    id = crypto.randomUUID(),
    code = crypto.randomUUID(),
    order = crypto.randomUUID();
  const members: string[] = [];
  const account = async (anon = false, ago?: number) => {
    const uid = crypto.randomUUID();
    members.push(uid);
    await db.insert(user).values({
      id: uid,
      ...nativeUserLifecycleFields(
        anon,
        ago === undefined ? undefined : Date.now() - ago
      ),
      isAnonymous: anon,
      name: 'Synthetic',
      email: uid + '@example.test',
    });
    return uid;
  };
  const totals = async () =>
    (
      await db
        .select()
        .from(saasAffiliates)
        .where(eq(saasAffiliates.id, id))
        .limit(1)
    )[0];
  const records = () =>
    db
      .select()
      .from(saasAffiliateEvents)
      .where(eq(saasAffiliateEvents.affiliateId, id))
      .limit(100);
  const link = async (uid: string) =>
    captureAttribution(uid, { refCode: code });
  try {
    const affiliateOwner = await account();
    await db
      .insert(saasAffiliates)
      .values({ userId: affiliateOwner, id, code, commissionPercent: 20 });
    const buyer = await account(),
      second = await account();
    await Promise.all(Array.from({ length: 5 }, () => link(buyer)));
    await captureAttribution(second, {
      refCode: code,
      extra: { click_id: 'sample', offer_id: '321' },
    });
    const [direct] = await db
      .select()
      .from(saasUserAcquisitions)
      .where(eq(saasUserAcquisitions.userId, second))
      .limit(1);
    expect(direct?.refCode).toBe(code);
    expect(direct?.extra).not.toHaveProperty('offer_id');
    expect(await totals()).toMatchObject({
      totalReferrals: 2,
      totalEarningsCents: 0,
    });
    await Promise.all(
      Array.from({ length: 5 }, () => recordConversion(buyer, order, 10001))
    );
    await recordConversion(second, order, 10001);
    expect(await totals()).toMatchObject({ totalEarningsCents: 2000 });
    expect(
      (await records()).filter((row) => row.type === 'purchase')
    ).toHaveLength(1);
    await recordRefund(second, order, 10001);
    expect((await totals())?.totalEarningsCents).toBe(2000);
    await db
      .update(saasAffiliates)
      .set({ commissionPercent: 40 })
      .where(eq(saasAffiliates.id, id));
    await Promise.all(
      [2500, 1000, 2500, 2500].map((amount) =>
        recordRefund(buyer, order, amount)
      )
    );
    expect((await totals())?.totalEarningsCents).toBe(1500);
    await Promise.all(
      [10001, 5000, 10001].map((amount) => recordRefund(buyer, order, amount))
    );
    expect((await totals())?.totalEarningsCents).toBe(0);
    const rows = await records();
    for (const [kind, total] of [
      ['refund', 10001],
      ['clawback', 2000],
    ] as const)
      expect(
        rows
          .filter((row) => row.type === kind)
          .reduce((s, row) => s + (row.amountCents ?? 0), 0)
      ).toBe(total);
    const early = crypto.randomUUID();
    await recordRefund(second, early, 1000);
    await recordConversion(second, early, 1000);
    expect((await totals())?.totalEarningsCents).toBe(0);
    const third = await account(),
      other = crypto.randomUUID();
    await link(third);
    for (const value of [0, -5, 2.4, NaN, Number.MAX_SAFE_INTEGER])
      await recordConversion(third, other, value);
    await recordConversion(third, 'unknown', 1000);
    const constraint = sql.identifier(
      'test_aff_' + partner.replaceAll('-', '')
    );
    await db.execute(
      sql`alter table saas_affiliate_events add constraint ${constraint} check (type <> 'commission' or affiliate_id <> ${sql.raw("'" + id + "'")}) not valid`
    );
    try {
      await recordConversion(third, other, 1000);
      expect(
        (
          await db
            .select()
            .from(saasReferrals)
            .where(eq(saasReferrals.referredUserId, third))
            .limit(1)
        )[0]?.status
      ).toBe('pending');
      expect(
        (await records()).filter((row) => row.type === 'purchase')
      ).toHaveLength(2);
    } finally {
      await db.execute(
        sql`alter table saas_affiliate_events drop constraint ${constraint}`
      );
    }
    await recordConversion(third, other, 1000);
    expect((await totals())?.totalEarningsCents).toBe(400);
    const guest = await account(true);
    await link(guest);
    await recordConversion(guest, crypto.randomUUID(), 900);
    const network = await account();
    await captureAttribution(network, {
      utmSource: '42',
      utmMedium: 'affiliate',
      utmCampaign: 'network',
      extra: { click_id: 'sample', offer_id: '321', callback: 'secret' },
    });
    await captureAttribution(network, {
      utmSource: 'other',
      extra: { click_id: 'second', offer_id: '123' },
    });
    await link(network);
    const [touch] = await db
      .select()
      .from(saasUserAcquisitions)
      .where(eq(saasUserAcquisitions.userId, network))
      .limit(1);
    expect(touch).toMatchObject({
      refCode: null,
      utmSource: '42',
      utmMedium: 'affiliate',
      utmCampaign: 'network',
    });
    expect(touch?.extra).toEqual({ click_id: 'sample', offer_id: '321' });
    // A partner replaces an ordinary visit of a guest or a new member, once.
    for (const visitor of [await account(true), await account()]) {
      await captureAttribution(visitor, {
        utmSource: 'search',
        extra: { referrer: 'https://search.example' },
      });
      await captureAttribution(visitor, { utmSource: 'newsletter' });
      await captureAttribution(visitor, {
        utmSource: 'partner-7',
        extra: { click_id: 'late', offer_id: '321' },
      });
      await captureAttribution(visitor, { extra: { fpr: 'too-late' } });
      const [paid] = await db
        .select()
        .from(saasUserAcquisitions)
        .where(eq(saasUserAcquisitions.userId, visitor))
        .limit(1);
      expect(paid).toMatchObject({
        utmSource: 'partner-7',
        extra: { click_id: 'late', offer_id: '321' },
      });
    }
    // An older member keeps the visit that brought them.
    const settled = await account(false, 7200000);
    await captureAttribution(settled, { utmSource: 'search' });
    await captureAttribution(settled, { extra: { click_id: 'late' } });
    const [kept] = await db
      .select()
      .from(saasUserAcquisitions)
      .where(eq(saasUserAcquisitions.userId, settled))
      .limit(1);
    expect(kept).toMatchObject({ utmSource: 'search', extra: null });
    const ambiguous = await account();
    await captureAttribution(
      ambiguous,
      {
        utmSource: 'network',
        extra: { click_id: 'sample', binomid: 'other', offer_id: '123' },
      },
      { required: true }
    );
    const [stored] = await db
      .select()
      .from(saasUserAcquisitions)
      .where(eq(saasUserAcquisitions.userId, ambiguous))
      .limit(1);
    expect(stored?.extra).toEqual({ click_id: 'sample', binomid: 'other' });
    await db.execute(
      sql`update saas_user_acquisitions set extra='{"click_id":"sample","offer_id":"123","binomid":false}'::jsonb where user_id=${ambiguous}`
    );
    const exportData = await exported(ambiguous);
    expect(exportData).toMatchObject({
      touch: { utmSource: 'network', extra: { click_id: 'sample' } },
      referral: null,
    });
    expect(JSON.stringify(exportData)).not.toContain('offer_id');
    const privateCampaign = await account();
    await captureAttribution(
      privateCampaign,
      {
        utmSource: 'name@example.test',
        utmMedium: 'network',
        utmCampaign: 'token=hidden',
        extra: {
          utm_term: 'https://example.test/private',
          utm_content: 'banner',
        },
      },
      { required: true }
    );
    const [filtered] = await db
      .select()
      .from(saasUserAcquisitions)
      .where(eq(saasUserAcquisitions.userId, privateCampaign))
      .limit(1);
    expect(filtered).toMatchObject({
      utmSource: null,
      utmMedium: 'network',
      utmCampaign: null,
      extra: { utm_content: 'banner' },
    });
    expect(JSON.stringify(filtered)).not.toMatch(/hidden|private|example/);
    await db.execute(
      sql`update saas_user_acquisitions set utm_campaign='name@example.test',utm_source='token%3Dhidden',extra='{"utm_term":"redirect=hidden"}'::jsonb where user_id=${privateCampaign}`
    );
    const exportedCampaign = await exported(privateCampaign);
    expect(exportedCampaign).toMatchObject({ touch: { utmMedium: 'network' } });
    expect(JSON.stringify(exportedCampaign)).not.toMatch(/hidden|example/);
    // Older than the hour in which a partner may still replace an ordinary visit.
    const organic = await account(false, 7200000);
    await captureAttribution(organic, {
      utmSource: 'organic',
      extra: {
        token: 'private',
        landing_page: '/de/reset-password/session?token=private',
        referrer: 'https://example.test/other?email=private',
        utm_content: 'banner',
      },
    });
    expect(
      (
        await db
          .select()
          .from(saasUserAcquisitions)
          .where(eq(saasUserAcquisitions.userId, organic))
          .limit(1)
      )[0]?.extra
    ).toEqual({ referrer: 'https://example.test', utm_content: 'banner' });
    await captureReferral(organic, code);
    await link(organic);
    const blocked = await account();
    await blockUserWrites(db, blocked);
    await link(blocked);
    await expect(
      captureAttribution(blocked, { refCode: code }, { required: true })
    ).rejects.toThrow('Attribution unavailable');
    await captureAttribution(buyer, { refCode: code }, { required: true });
    expect(await totals()).toMatchObject({
      totalReferrals: 4,
      totalEarningsCents: 400,
    });
    await db.execute(
      sql`update saas_user_acquisitions set extra='{"click_id":"kept","callback":"private","utm_content":5,"landing_page":"/support/ticket","referrer":"https://example.test/a?token=private"}'::jsonb where user_id=${organic}`
    );
    const organicData = await exported(organic);
    expect(organicData).toMatchObject({
      touch: {
        utmSource: 'organic',
        extra: { click_id: 'kept', referrer: 'https://example.test' },
      },
      referral: null,
      affiliate: null,
    });
    expect(JSON.stringify(organicData)).not.toMatch(
      /callback|private|utm_content|support/
    );
    const partnerData = await exported(affiliateOwner);
    expect(partnerData).toMatchObject({
      touch: null,
      affiliate: { code, totalReferrals: 4, totalEarningsCents: 400 },
      referral: null,
    });
    const buyerData = await exported(third);
    expect(buyerData).toMatchObject({
      touch: { refCode: code },
      referral: { status: 'converted' },
      affiliate: null,
    });
    for (const key of [affiliateOwner, id, third, other, order, buyer])
      expect(JSON.stringify([partnerData, buyerData])).not.toContain(key);
    await expect(runGuard('user.anonymize', organic)).rejects.toThrow();
    expect(await exported(organic)).toEqual(organicData);
    for (const owner of [organic, third, affiliateOwner]) {
      await blockUserWrites(db, owner);
      await runGuard('user.anonymize', owner);
      await runGuard('user.anonymize', owner);
      expect(await exported(owner)).toMatchObject({ touch: null });
    }
    expect(await exported(network)).toMatchObject({
      touch: { utmSource: '42' },
    });
    await link(await account());
    expect(await totals()).toMatchObject({
      status: 'suspended',
      totalReferrals: 4,
      totalEarningsCents: 400,
    });
    await recordRefund(third, other, 1000);
    await recordRefund(third, other, 1000);
    expect(await totals()).toMatchObject({
      status: 'suspended',
      totalEarningsCents: 0,
    });
    expect(
      (await records()).filter(
        (row) =>
          row.type === 'clawback' &&
          row.amountCents === 400 &&
          typeof row.metadata === 'object' &&
          row.metadata !== null &&
          'transactionId' in row.metadata &&
          row.metadata.transactionId === other
      )
    ).toHaveLength(1);
  } finally {
    dispose();
    await db.delete(saasAffiliates).where(eq(saasAffiliates.id, id));
    if (members.length) {
      await db
        .delete(saasUserAcquisitions)
        .where(inArray(saasUserAcquisitions.userId, members));
      await db.delete(user).where(inArray(user.id, members));
    }
    await client.end();
  }
});
