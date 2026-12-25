import { TRPCError } from '@trpc/server';
import { and, eq, inArray, sql } from 'drizzle-orm';

import {
  saasAffiliates as affiliates,
  saasAffiliateEvents as events,
  saasReferrals as referrals,
} from '@/core-affiliates/schema/affiliates';
import { saasUserAcquisitions } from '@/core-affiliates/schema/attributions';
import {
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { readUserLifecycle } from '@/core/lib/auth/user-lifecycle';
import { createLogger } from '@/core/lib/infra/logger';
import { type DrizzleDB, type DrizzleDBOrTx, db } from '@/server/db';

const log = createLogger('affiliates');

export async function canRefer(tx: DrizzleDBOrTx, userId: string) {
  const member = await readUserLifecycle(tx, userId);
  return (
    member.origin === 'native' &&
    (member.anonymous ||
      (!!member.registeredAt && Date.now() - member.registeredAt <= 3600000))
  );
}
export async function insertReferral(
  tx: DrizzleDBOrTx,
  userId: string,
  refCode: string
) {
  if (!refCode.trim() || refCode.length > 50) return;
  const [partner] = await tx
    .select({ id: affiliates.id, userId: affiliates.userId })
    .from(affiliates)
    .where(
      and(
        eq(affiliates.status, 'active'),
        eq(affiliates.code, refCode),
        userWritableCondition(sql`${affiliates.userId}`)
      )
    )
    .limit(1)
    .for('update');
  if (!partner || partner.userId === userId) return;
  const [row] = await tx
    .insert(referrals)
    .values({ affiliateId: partner.id, referredUserId: userId })
    .onConflictDoNothing({ target: referrals.referredUserId })
    .returning({ id: referrals.id });
  if (!row) return;
  await tx
    .insert(events)
    .values({ affiliateId: partner.id, referralId: row.id, type: 'signup' });
  await tx
    .update(affiliates)
    .set({ totalReferrals: sql`${affiliates.totalReferrals}+1` })
    .where(eq(affiliates.id, partner.id));
}

/** Server registration hook. Acquisitions with a ref code use insertReferral in their own transaction. */
export async function captureReferral(
  userId: string,
  refCode: string
): Promise<void> {
  try {
    await withUserWrite(db, userId, async (tx) => {
      const account = await readUserLifecycle(tx, userId);
      if (
        account.origin !== 'native' ||
        !account.registeredAt ||
        Date.now() - account.registeredAt > 3600000
      )
        return;
      const [won] = await tx
        .insert(saasUserAcquisitions)
        .values({ userId, refCode })
        .onConflictDoNothing({ target: saasUserAcquisitions.userId })
        .returning({ id: saasUserAcquisitions.id });
      if (won) await insertReferral(tx, userId, refCode);
    });
  } catch {
    log.error('Failed to record affiliate signup');
  }
}

export function validPartnerPayment(reference: string, cents: number) {
  return (
    typeof reference === 'string' &&
    reference.trim() === reference &&
    reference.length > 0 &&
    reference.length <= 512 &&
    reference !== 'unknown' &&
    Number.isSafeInteger(cents) &&
    cents > 0 &&
    cents <= 2147483647
  );
}
type Owner = { id: string; affiliateId: string };
async function lockedReferral(
  tx: DrizzleDBOrTx,
  userId: string,
  reference: string
) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${'affiliate:' + reference},0))`
  );
  const [ref] = await tx
    .select({
      id: referrals.id,
      affiliateId: referrals.affiliateId,
      status: referrals.status,
    })
    .from(referrals)
    .where(eq(referrals.referredUserId, userId))
    .limit(1)
    .for('update');
  return ref;
}
export async function partnerEvidence(
  tx: DrizzleDBOrTx,
  ref: Owner,
  transactionId: string
) {
  const rows = await tx
    .select({
      type: events.type,
      amountCents: events.amountCents,
      affiliateId: events.affiliateId,
      referralId: events.referralId,
      rate: sql<unknown>`${events.metadata}->'rate'`,
    })
    .from(events)
    .where(
      and(
        inArray(events.type, [
          'purchase',
          'commission',
          'refund',
          'clawback',
          'refund_pending',
        ]),
        sql`${events.metadata}->>'transactionId' = ${transactionId}`
      )
    )
    .limit(1001);
  // Ambiguous references require reconciliation. Never borrow another owner's purchase.
  if (
    rows.length > 1000 ||
    rows.some(
      (row) =>
        row.affiliateId !== ref.affiliateId ||
        row.referralId !== ref.id ||
        row.amountCents === null ||
        row.amountCents < 0
    )
  )
    return null;
  const sum = (type: string) =>
    rows.reduce(
      (total, row) => total + (row.type === type ? (row.amountCents ?? 0) : 0),
      0
    );
  return {
    purchases: rows.filter((r) => r.type === 'purchase').length,
    commissions: rows.filter((r) => r.type === 'commission').length,
    rate: rows.find((row) => row.type === 'commission')?.rate,
    purchase: sum('purchase'),
    commission: sum('commission'),
    refunded: sum('refund'),
    recovered: sum('clawback'),
    pending: rows.reduce(
      (m, r) =>
        r.type === 'refund_pending' ? Math.max(m, r.amountCents ?? 0) : m,
      0
    ),
  };
}
async function applyRefund(
  tx: DrizzleDBOrTx,
  ref: Owner,
  transactionId: string,
  amount: number,
  prior: NonNullable<Awaited<ReturnType<typeof partnerEvidence>>>
) {
  if (
    prior.purchases !== 1 ||
    prior.commissions !== 1 ||
    prior.purchase <= 0 ||
    prior.commission > prior.purchase ||
    prior.recovered > prior.commission
  )
    return;
  const target = Math.min(amount, prior.purchase);
  if (target <= prior.refunded) return;
  // Half-up rounding on cumulative totals avoids a cent of drift on split refunds.
  const denominator = BigInt(prior.purchase);
  const proportional = (cents: number) =>
    Number(
      (BigInt(prior.commission) * BigInt(cents) + denominator / BigInt(2)) /
        denominator
    );
  // A historical one-sided reversal is not safe to repair from a webhook.
  if (prior.recovered !== proportional(prior.refunded)) return;
  const due = proportional(target);
  const delta = due - prior.recovered;
  const linkage = { affiliateId: ref.affiliateId, referralId: ref.id };
  await tx.insert(events).values([
    {
      ...linkage,
      type: 'refund',
      amountCents: target - prior.refunded,
      metadata: { transactionId },
    },
    ...(delta
      ? [
          {
            ...linkage,
            type: 'clawback',
            amountCents: delta,
            metadata: {
              transactionId,
              refundedCents: target,
              purchaseCents: prior.purchase,
            },
          },
        ]
      : []),
  ]);
  if (delta)
    await tx
      .update(affiliates)
      .set({
        totalEarningsCents: sql`GREATEST(${affiliates.totalEarningsCents}-${delta},0)`,
        updatedAt: new Date(),
      })
      .where(eq(affiliates.id, ref.affiliateId));
}

async function convert(
  tx: DrizzleDBOrTx,
  userId: string,
  transactionId: string,
  amountCents: number
) {
  const ref = await lockedReferral(tx, userId, transactionId);
  if (!ref || ref.status !== 'pending') return;
  const subject = await readUserLifecycle(tx, userId);
  if (subject.anonymous || subject.origin !== 'native' || !subject.registeredAt)
    return;
  const prior = await partnerEvidence(tx, ref, transactionId);
  if (
    !prior ||
    prior.purchases ||
    prior.commissions ||
    prior.recovered ||
    prior.refunded
  )
    return;
  const [affiliate] = await tx
    .select({
      rate: affiliates.commissionPercent,
      owner: affiliates.userId,
    })
    .from(affiliates)
    .where(
      and(
        eq(affiliates.id, ref.affiliateId),
        eq(affiliates.status, 'active'),
        userWritableCondition(userId),
        userWritableCondition(sql`${affiliates.userId}`)
      )
    )
    .limit(1)
    .for('update');
  if (
    !affiliate ||
    affiliate.owner === userId ||
    affiliate.rate < 0 ||
    affiliate.rate > 100
  )
    return;
  const commission = Math.round((amountCents * affiliate.rate) / 100);
  const linkage = { affiliateId: ref.affiliateId, referralId: ref.id };
  await tx
    .update(referrals)
    .set({ status: 'converted', convertedAt: new Date() })
    .where(eq(referrals.id, ref.id));
  await tx.insert(events).values([
    {
      ...linkage,
      type: 'purchase',
      amountCents,
      metadata: { transactionId },
    },
    {
      ...linkage,
      type: 'commission',
      amountCents: commission,
      metadata: { transactionId, rate: affiliate.rate },
    },
  ]);
  await tx
    .update(affiliates)
    .set({
      totalEarningsCents: sql`${affiliates.totalEarningsCents}+${commission}`,
      updatedAt: new Date(),
    })
    .where(eq(affiliates.id, ref.affiliateId));
  if (prior.pending)
    await applyRefund(tx, ref, transactionId, prior.pending, {
      ...prior,
      purchases: 1,
      commissions: 1,
      purchase: amountCents,
      rate: affiliate.rate,
      commission,
    });
  return true;
}

export type ReadPartnerReceipt = (
  tx: DrizzleDBOrTx,
  since: Date
) => Promise<{
  reference: string;
  amountCents: number;
  paidAt: Date;
  refunded: boolean;
} | null>;

/** Re-read ownership and the first qualifying receipt in the same transaction as the journal. */
export async function reconcilePartner(
  db: DrizzleDB,
  userId: string,
  read: ReadPartnerReceipt
) {
  return withUserWrite(db, userId, async (tx) => {
    const [ref] = await tx
      .select({
        id: referrals.id,
        createdAt: referrals.createdAt,
        status: referrals.status,
        affiliateId: referrals.affiliateId,
      })
      .from(referrals)
      .where(eq(referrals.referredUserId, userId))
      .limit(1);
    if (!ref) return 'unattributed';
    const account = await readUserLifecycle(tx, userId);
    if (
      account.origin !== 'native' ||
      !account.registeredAt ||
      account.anonymous
    )
      return 'held';
    // Require the original first-touch association, even for an already credited sale.
    const [link] = await tx
      .select({
        owner: affiliates.userId,
        code: affiliates.code,
        source: saasUserAcquisitions.refCode,
      })
      .from(affiliates)
      .innerJoin(saasUserAcquisitions, eq(saasUserAcquisitions.userId, userId))
      .where(eq(affiliates.id, ref.affiliateId))
      .limit(1)
      .for('share', { of: saasUserAcquisitions });
    if (!link || link.owner === userId || link.code !== link.source)
      return 'held';
    const publisher = await readUserLifecycle(tx, link.owner);
    if (
      publisher.origin !== 'native' ||
      !publisher.registeredAt ||
      publisher.anonymous
    )
      return 'held';
    const signups = await tx
      .select({ owner: events.affiliateId })
      .from(events)
      .where(and(eq(events.referralId, ref.id), eq(events.type, 'signup')))
      .limit(2);
    if (signups.length !== 1 || signups[0]?.owner !== ref.affiliateId)
      return 'held';
    const since = new Date(account.registeredAt);
    const receipt = await read(tx, since);
    if (!receipt) return ref.status === 'pending' ? 'waiting' : 'held';
    const { reference, amountCents, paidAt, refunded } = receipt;
    if (
      !validPartnerPayment(reference, amountCents) ||
      !Number.isFinite(paidAt.getTime()) ||
      paidAt < since ||
      paidAt < ref.createdAt ||
      paidAt.getTime() > Date.now()
    )
      return 'held';
    const locked = await lockedReferral(tx, userId, reference);
    if (
      !locked ||
      locked.id !== ref.id ||
      locked.affiliateId !== ref.affiliateId
    )
      return 'held';
    // A referral earns exactly once. Hold even unkeyed legacy rows for review.
    const [conflict] = await tx
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.referralId, ref.id),
          inArray(events.type, [
            'purchase',
            'commission',
            'refund',
            'clawback',
          ]),
          sql`${events.metadata}->>'transactionId' IS DISTINCT FROM ${reference}`
        )
      )
      .limit(1);
    if (conflict) return 'held';
    if (locked.status === 'pending') {
      if (!(await convert(tx, userId, reference, amountCents))) return 'held';
    } else if (locked.status !== 'converted') return 'held';
    const prior = await partnerEvidence(tx, ref, reference);
    if (
      !prior ||
      prior.purchase !== amountCents ||
      prior.purchases !== 1 ||
      prior.commissions !== 1 ||
      typeof prior.rate !== 'number' ||
      !Number.isInteger(prior.rate) ||
      prior.rate < 0 ||
      prior.rate > 100 ||
      prior.commission !== Math.round((amountCents * prior.rate) / 100)
    )
      return 'held';
    if (refunded) await applyRefund(tx, ref, reference, amountCents, prior);
    const final = refunded ? await partnerEvidence(tx, ref, reference) : prior;
    if (
      !final ||
      final.refunded !== (refunded ? amountCents : 0) ||
      final.recovered !== (refunded ? prior.commission : 0)
    )
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Partner settlement mismatch',
      });
    return refunded ? 'reversed' : 'confirmed';
  });
}

/** First paid conversion only. Caller supplies an authoritative, provider-scoped payment reference. */
export async function recordConversion(
  userId: string,
  transactionId: string,
  amountCents: number
): Promise<void> {
  if (!validPartnerPayment(transactionId, amountCents)) return;
  try {
    await withUserWrite(db, userId, async (tx) => {
      await convert(tx, userId, transactionId, amountCents);
    });
  } catch {
    log.error('Failed to record affiliate conversion');
  }
}

/** amountRefundedCents is the authoritative cumulative refunded amount for this one original purchase. */
export async function recordRefund(
  userId: string,
  transactionId: string,
  amountRefundedCents: number
): Promise<void> {
  if (!validPartnerPayment(transactionId, amountRefundedCents)) return;
  try {
    await db.transaction(async (tx) => {
      const ref = await lockedReferral(tx, userId, transactionId);
      if (!ref) return;
      const prior = await partnerEvidence(tx, ref, transactionId);
      if (!prior) return;
      if (ref.status === 'pending') {
        if (
          !prior.purchases &&
          !prior.commissions &&
          !prior.refunded &&
          !prior.recovered &&
          prior.pending < amountRefundedCents
        )
          await tx.insert(events).values({
            affiliateId: ref.affiliateId,
            referralId: ref.id,
            type: 'refund_pending',
            amountCents: amountRefundedCents,
            metadata: { transactionId },
          });
        return;
      }
      if (ref.status === 'converted')
        await applyRefund(tx, ref, transactionId, amountRefundedCents, prior);
    });
  } catch {
    log.error('Failed to record affiliate reversal');
  }
}
