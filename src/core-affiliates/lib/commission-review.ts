import type { AffiliatesDeps } from '../deps';
import { partnerEvidence, validPartnerPayment } from './affiliates';
import { TRPCError } from '@trpc/server';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { z } from 'zod';

import {
  saasAffiliates as affiliates,
  saasAffiliateEvents as events,
  saasReferrals as referrals,
} from '@/core-affiliates/schema/affiliates';
import { saasUserAcquisitions as acquisitions } from '@/core-affiliates/schema/attributions';
import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import { isSessionInvalidated } from '@/core/lib/auth/session-invalidation';
import { readUserLifecycle } from '@/core/lib/auth/user-lifecycle';
import { getScope } from '@/core/lib/infra/scope';
import { sitesEnabled } from '@/core/lib/site/registry';
import { Policy } from '@/core/policy';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { session, user } from '@/server/db/schema/auth';

export type AffiliateReviewContext = {
  db: DrizzleDB;
  headers: Headers;
  session: {
    user: { id: string; role?: string | null };
    session?: { id: string } | null;
  };
};
type Adapter = NonNullable<AffiliatesDeps['commissionReview']>;
export const commissionReviewInput = z
  .object({ id: z.string().uuid(), after: z.string().uuid().optional() })
  .strict();
function denied(): never {
  throw new TRPCError({ code: 'FORBIDDEN' });
}
export async function authorizeAffiliateReview(
  tx: DrizzleDBOrTx,
  ctx: AffiliateReviewContext
) {
  const actor = ctx.session.user;
  const browser = ctx.session.session;
  if (
    !browser ||
    isImpersonation(browser) ||
    !actor.role ||
    !Policy.for(actor.role).can('section.billing') ||
    !ctx.headers ||
    ctx.headers.has('authorization') ||
    ctx.headers.has('x-api-key') ||
    sitesEnabled() ||
    getScope()
  )
    denied();
  const [current] = await tx
    .select({ createdAt: session.createdAt })
    .from(session)
    .innerJoin(user, eq(user.id, session.userId))
    .where(
      and(
        eq(session.id, browser.id),
        eq(user.id, actor.id),
        eq(user.role, actor.role),
        eq(user.banned, false),
        eq(user.isAnonymous, false),
        userWritableCondition(actor.id),
        sql`${session.expiresAt}>clock_timestamp() AT TIME ZONE 'UTC'`
      )
    )
    .limit(1)
    .for('share');
  if (!current || isSessionInvalidated(actor.id, current.createdAt)) denied();
}

async function verify(
  tx: DrizzleDBOrTx,
  adapter: Adapter,
  partner: typeof affiliates.$inferSelect,
  ref: typeof referrals.$inferSelect
) {
  const held = { state: 'held' as const };
  if (ref.referredUserId === partner.userId) return held;
  const buyer = await readUserLifecycle(tx, ref.referredUserId);
  if (buyer.origin !== 'native') return held;
  const [touch] = await tx
    .select({ code: acquisitions.refCode })
    .from(acquisitions)
    .where(eq(acquisitions.userId, ref.referredUserId))
    .limit(1);
  if (touch?.code !== partner.code) return held;
  const rows = await tx
    .select({
      type: events.type,
      owner: events.affiliateId,
      reference: sql<unknown>`${events.metadata}->>'transactionId'`,
    })
    .from(events)
    .where(eq(events.referralId, ref.id))
    .limit(1002);
  if (
    rows.length > 1001 ||
    rows.some((row) => row.owner !== partner.id) ||
    rows.filter((row) => row.type === 'signup').length !== 1
  )
    return held;
  const waiting =
    ref.status === 'pending' && !ref.convertedAt && rows.length === 1;
  if (buyer.anonymous || !buyer.registeredAt)
    return waiting && buyer.anonymous ? { state: 'waiting' as const } : held;
  const since = new Date(buyer.registeredAt);
  const receipt = await adapter.receipt(ref.referredUserId)(tx, since);
  if (!receipt) return waiting ? { state: 'waiting' as const } : held;
  const { reference, paidAt, amountCents, refunded } = receipt;
  if (
    ref.status !== 'converted' ||
    !ref.convertedAt ||
    !validPartnerPayment(reference, amountCents) ||
    !Number.isFinite(paidAt.getTime()) ||
    paidAt < since ||
    paidAt < ref.createdAt ||
    paidAt.getTime() > Date.now() ||
    rows.some(
      (row) =>
        row.type !== 'signup' &&
        (![
          'purchase',
          'commission',
          'refund',
          'clawback',
          'refund_pending',
        ].includes(row.type) ||
          row.reference !== reference)
    )
  )
    return held;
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
    prior.commission !== Math.round((amountCents * prior.rate) / 100) ||
    prior.pending > prior.refunded ||
    prior.refunded !== (refunded ? amountCents : 0) ||
    prior.recovered !== (refunded ? prior.commission : 0)
  )
    return held;
  return {
    state: refunded ? ('reversed' as const) : ('matched' as const),
    rate: prior.rate,
    purchaseCents: prior.purchase,
    commissionCents: prior.commission,
    recoveredCents: prior.recovered,
  };
}

export async function reviewCommissions(
  ctx: AffiliateReviewContext,
  input: z.infer<typeof commissionReviewInput>,
  adapter: Adapter | undefined
) {
  return ctx.db.transaction(
    async (tx) => {
      await authorizeAffiliateReview(tx, ctx);
      if (!adapter?.enabled()) return null;
      const [partner] = await tx
        .select()
        .from(affiliates)
        .where(eq(affiliates.id, input.id))
        .limit(1);
      if (!partner || partner.userId === ctx.session.user.id) denied();
      const owner = await readUserLifecycle(tx, partner.userId);
      if (owner.anonymous || owner.origin !== 'native' || !owner.registeredAt)
        denied();
      const [aggregate] = await tx
        .select({
          net: sql<number>`coalesce(sum(case when ${events.type}='commission' then ${events.amountCents} when ${events.type}='clawback' then -${events.amountCents} else 0 end),0)`.mapWith(
            Number
          ),
          signups:
            sql<number>`count(*) filter(where ${events.type}='signup')`.mapWith(
              Number
            ),
          invalid:
            sql<number>`count(*) filter(where ${referrals.id} is null or ${events.type} not in ('signup','purchase','commission','refund','clawback','refund_pending') or (${events.type}<>'signup' and (${events.amountCents} is null or ${events.amountCents}<0)))`.mapWith(
              Number
            ),
        })
        .from(events)
        .leftJoin(
          referrals,
          and(
            eq(referrals.id, events.referralId),
            eq(referrals.affiliateId, events.affiliateId)
          )
        )
        .where(eq(events.affiliateId, input.id))
        .limit(1);
      const [total] = await tx
        .select({ count: sql<number>`count(*)`.mapWith(Number) })
        .from(referrals)
        .where(eq(referrals.affiliateId, input.id))
        .limit(1);
      const countersMatch =
        aggregate?.invalid === 0 &&
        aggregate.net === partner.totalEarningsCents &&
        aggregate.signups === partner.totalReferrals &&
        total?.count === partner.totalReferrals;
      const refs = await tx
        .select()
        .from(referrals)
        .where(
          and(
            eq(referrals.affiliateId, input.id),
            input.after ? gt(referrals.id, input.after) : undefined
          )
        )
        .orderBy(asc(referrals.id))
        .limit(11);
      const rows = [];
      for (const ref of refs.slice(0, 10)) {
        const result = await verify(tx, adapter, partner, ref).catch(
          (err: unknown) => {
            if (
              err instanceof TRPCError &&
              ['FORBIDDEN', 'PRECONDITION_FAILED'].includes(err.code)
            )
              return { state: 'held' as const };
            throw err;
          }
        );
        rows.push({ id: ref.id, ...result });
      }
      if (!adapter.enabled()) denied();
      await authorizeAffiliateReview(tx, ctx);
      return {
        countersMatch,
        active: partner.status === 'active',
        rows,
        next: refs.length > 10 ? refs[9]?.id : null,
      };
    },
    { isolationLevel: 'repeatable read' }
  );
}
