import { getAffiliatesDeps } from '../deps';
import {
  type AffiliateReviewContext,
  authorizeAffiliateReview,
  commissionReviewInput,
  reviewCommissions,
} from '../lib/commission-review';
import { inviteReviewInput, reviewInvites } from '../lib/invite-review';
import {
  claimInvite,
  inviteCode,
  inviteOverview,
  issueInvite,
  lockInviteMember,
  verifyInviteBrowser,
} from '../lib/member-invites';
import {
  listPartnerCodes,
  partnerListInput,
  retryPartnerReports,
} from '../lib/partner-reporting';
import { TRPCError } from '@trpc/server';
import { and, count, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import {
  saasAffiliateEvents,
  saasAffiliates,
  saasReferrals,
} from '@/core-affiliates/schema/affiliates';
import { paginatedResult, parsePagination } from '@/core/crud/admin-crud';
import { MAX_PAGE } from '@/core/crud/router-schemas';
import {
  lockUserWriteFence,
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import { hasRequestMarketingConsent } from '@/core/lib/consent/storage';
import type { DrizzleDBOrTx } from '@/server/db';
import { cmsAuditLog } from '@/server/db/schema/audit';
import {
  createTRPCRouter,
  protectedProcedure,
  sectionProcedure,
} from '@/server/trpc';

function generateAffiliateCode(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let code = '';
  for (let i = 0; i < 8; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

const affiliateAdminProcedure = sectionProcedure('billing').meta({
  mcp: false,
});
const visibleOwner = userWritableCondition(sql`${saasAffiliates.userId}`);
const renderedOwner = z.object({ owner: z.string().min(1).max(200) }).strict();
const memberProcedure = protectedProcedure
  .meta({ mcp: false })
  .input(renderedOwner.strip())
  .use(({ ctx, input, next }) => {
    if (
      input.owner !== ctx.session.user.id ||
      !ctx.session.session?.id ||
      isImpersonation(ctx.session.session) ||
      ctx.headers.has('authorization') ||
      ctx.headers.has('x-api-key')
    )
      throw new TRPCError({ code: 'FORBIDDEN' });
    return next({
      ctx: {
        inviteBrowser: {
          sessionId: ctx.session.session.id,
          activeOrganizationId: ctx.activeOrganizationId ?? null,
        },
      },
    });
  });
function programEnabled() {
  const enabled = getAffiliatesDeps().partnerProgramEnabled;
  return !enabled || enabled() === true;
}
const statusSchema = z.enum(['active', 'suspended', 'banned']);
async function withBilling<T>(
  ctx: AffiliateReviewContext,
  work: (tx: DrizzleDBOrTx) => Promise<T>
) {
  return ctx.db.transaction(async (tx) => {
    await authorizeAffiliateReview(tx, ctx);
    const result = await work(tx);
    await authorizeAffiliateReview(tx, ctx);
    return result;
  });
}
function reviewBrowser(ctx: AffiliateReviewContext, displayed?: string) {
  const id = ctx.session.session?.id;
  if (!id || (displayed !== undefined && displayed !== id))
    throw new TRPCError({ code: 'FORBIDDEN' });
  return id;
}
const partnerEdit = z
  .object({
    id: z.string().uuid(),
    browserId: z.string().min(1).max(200),
  })
  .strict();
const rate = z.number().int().min(0).max(100);
async function lockPartner(tx: DrizzleDBOrTx, id: string, actor: string) {
  const [partner] = await tx
    .select({ owner: saasAffiliates.userId })
    .from(saasAffiliates)
    .where(and(eq(saasAffiliates.id, id), visibleOwner))
    .limit(1);
  if (!partner) throw new TRPCError({ code: 'NOT_FOUND' });
  if (partner.owner === actor) throw new TRPCError({ code: 'FORBIDDEN' });
  await lockUserWriteFence(tx, partner.owner);
}

export const affiliatesRouter = createTRPCRouter({
  inviteOverview: memberProcedure.query(({ ctx }) => {
    return inviteOverview(ctx.db, ctx.session.user.id, ctx.inviteBrowser);
  }),
  issueInvite: memberProcedure
    .input(renderedOwner.extend({ previous: inviteCode.nullable() }))
    .mutation(({ ctx, input }) => {
      return issueInvite(
        ctx.db,
        ctx.session.user.id,
        input.previous,
        ctx.inviteBrowser
      );
    }),
  claimInvite: memberProcedure
    .input(renderedOwner.extend({ code: inviteCode }))
    .mutation(({ ctx, input }) => {
      if (!hasRequestMarketingConsent(ctx.headers))
        throw new TRPCError({ code: 'FORBIDDEN' });
      return claimInvite(
        ctx.db,
        ctx.session.user.id,
        input.code,
        ctx.inviteBrowser
      );
    }),
  // ─── Customer (memberProcedure) ────────────────────────────────────────

  /** Get own affiliate info (or null) */
  getMyAffiliate: memberProcedure.query(({ ctx }) =>
    ctx.db.transaction(async (tx) => {
      await verifyInviteBrowser(tx, ctx.session.user.id, ctx.inviteBrowser);
      const [affiliate] = await tx
        .select()
        .from(saasAffiliates)
        .where(
          and(
            eq(saasAffiliates.userId, ctx.session.user.id),
            userWritableCondition(ctx.session.user.id)
          )
        )
        .limit(1);

      await verifyInviteBrowser(tx, ctx.session.user.id, ctx.inviteBrowser);
      return affiliate ?? null;
    })
  ),

  /** Register as an affiliate */
  register: memberProcedure.mutation(async ({ ctx }) => {
    const userId = ctx.session.user.id;

    const code = generateAffiliateCode();
    const id = crypto.randomUUID();
    await withUserWrite(ctx.db, userId, async (tx) => {
      await lockInviteMember(tx, userId);
      await verifyInviteBrowser(tx, userId, ctx.inviteBrowser);
      if (!programEnabled())
        throw new TRPCError({ code: 'PRECONDITION_FAILED' });
      const [created] = await tx
        .insert(saasAffiliates)
        .values({ id, userId, code })
        .onConflictDoNothing()
        .returning({ id: saasAffiliates.id });
      if (!created)
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Already registered as affiliate',
        });
      await tx.insert(cmsAuditLog).values({
        userId,
        action: 'affiliate.register',
        entityType: 'affiliate',
        entityId: id,
        metadata: {},
      });
      await verifyInviteBrowser(tx, userId, ctx.inviteBrowser);
      if (!programEnabled())
        throw new TRPCError({ code: 'PRECONDITION_FAILED' });
    });

    return { id, code };
  }),

  /** Get own referral stats */
  getStats: memberProcedure.query(({ ctx }) =>
    ctx.db.transaction(async (tx) => {
      await verifyInviteBrowser(tx, ctx.session.user.id, ctx.inviteBrowser);
      const [affiliate] = await tx
        .select()
        .from(saasAffiliates)
        .where(
          and(
            eq(saasAffiliates.userId, ctx.session.user.id),
            userWritableCondition(ctx.session.user.id)
          )
        )
        .limit(1);

      const enabled = programEnabled();
      if (!affiliate && !enabled)
        throw new TRPCError({ code: 'PRECONDITION_FAILED' });
      if (!affiliate) return null;

      const referrals = await tx
        .select({
          id: saasReferrals.id,
          status: saasReferrals.status,
          createdAt: saasReferrals.createdAt,
          convertedAt: saasReferrals.convertedAt,
        })
        .from(saasReferrals)
        .where(eq(saasReferrals.affiliateId, affiliate.id))
        .orderBy(desc(saasReferrals.createdAt))
        .limit(100);

      const recentEvents = await tx
        .select({
          id: saasAffiliateEvents.id,
          type: saasAffiliateEvents.type,
          amountCents: saasAffiliateEvents.amountCents,
          createdAt: saasAffiliateEvents.createdAt,
        })
        .from(saasAffiliateEvents)
        .where(
          and(
            eq(saasAffiliateEvents.affiliateId, affiliate.id),
            sql`${saasAffiliateEvents.type} <> 'refund_pending'`
          )
        )
        .orderBy(desc(saasAffiliateEvents.createdAt))
        .limit(50);

      await verifyInviteBrowser(tx, ctx.session.user.id, ctx.inviteBrowser);
      return {
        affiliate,
        programEnabled: enabled && programEnabled(),
        referrals,
        recentEvents,
      };
    })
  ),

  // ─── Admin (sectionProcedure('billing')) ──────────────────────────────────

  inviteReview: affiliateAdminProcedure
    .meta({ mcp: false })
    .input(inviteReviewInput)
    .query(({ ctx, input }) =>
      reviewInvites(ctx, input, getAffiliatesDeps().inviteReview)
    ),
  commissionReview: affiliateAdminProcedure
    .meta({ mcp: false })
    .input(commissionReviewInput)
    .query(({ ctx, input }) =>
      reviewCommissions(ctx, input, getAffiliatesDeps().commissionReview)
    ),
  /** List all affiliates */
  partnerCodes: affiliateAdminProcedure
    .input(partnerListInput)
    .query(({ ctx, input }) =>
      withBilling(ctx, (tx) => listPartnerCodes(tx, input))
    ),

  retryPartnerReports: affiliateAdminProcedure
    .input(z.strictObject({ code: z.string().min(1).max(255) }))
    .mutation(async ({ ctx, input }) => {
      await withBilling(ctx, async () => undefined);
      return retryPartnerReports(ctx.db, ctx.session.user.id, input.code);
    }),

  adminList: affiliateAdminProcedure
    .input(
      z.object({
        status: z.enum(['active', 'suspended', 'banned']).optional(),
        page: z.number().int().min(1).max(MAX_PAGE).default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
      })
    )
    .query(async ({ ctx, input }) => {
      return withBilling(ctx, async (tx) => {
        const { page, pageSize, offset } = parsePagination(input);

        const conditions = [visibleOwner];
        if (input.status)
          conditions.push(eq(saasAffiliates.status, input.status));

        const where = and(...conditions);

        const [items, [countRow]] = await Promise.all([
          tx
            .select({
              id: saasAffiliates.id,
              code: saasAffiliates.code,
              commissionPercent: saasAffiliates.commissionPercent,
              status: saasAffiliates.status,
              totalReferrals: saasAffiliates.totalReferrals,
              totalEarningsCents: saasAffiliates.totalEarningsCents,
              createdAt: saasAffiliates.createdAt,
            })
            .from(saasAffiliates)
            .where(where)
            .orderBy(desc(saasAffiliates.createdAt), desc(saasAffiliates.id))
            .offset(offset)
            .limit(pageSize),
          tx.select({ count: count() }).from(saasAffiliates).where(where),
        ]);

        return {
          ...paginatedResult(items, countRow?.count ?? 0, page, pageSize),
          browserId: reviewBrowser(ctx),
          programEnabled: programEnabled(),
        };
      });
    }),

  /** Get affiliate detail + referrals + events */
  adminGet: affiliateAdminProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      return withBilling(ctx, async (tx) => {
        const [affiliate] = await tx
          .select()
          .from(saasAffiliates)
          .where(and(eq(saasAffiliates.id, input.id), visibleOwner))
          .limit(1);

        if (!affiliate) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Affiliate not found',
          });
        }

        const referrals = await tx
          .select({
            id: saasReferrals.id,
            status: saasReferrals.status,
            createdAt: saasReferrals.createdAt,
            convertedAt: saasReferrals.convertedAt,
          })
          .from(saasReferrals)
          .where(eq(saasReferrals.affiliateId, affiliate.id))
          .orderBy(desc(saasReferrals.createdAt))
          .limit(100);

        const events = await tx
          .select({
            id: saasAffiliateEvents.id,
            type: saasAffiliateEvents.type,
            amountCents: saasAffiliateEvents.amountCents,
            createdAt: saasAffiliateEvents.createdAt,
          })
          .from(saasAffiliateEvents)
          .where(
            and(
              eq(saasAffiliateEvents.affiliateId, affiliate.id),
              sql`${saasAffiliateEvents.type} <> 'refund_pending'`
            )
          )
          .orderBy(desc(saasAffiliateEvents.createdAt))
          .limit(100);

        return {
          ...affiliate,
          referrals,
          events,
          browserId: reviewBrowser(ctx),
        };
      });
    }),

  /** Update affiliate status */
  updateStatus: affiliateAdminProcedure
    .input(
      partnerEdit.extend({
        status: statusSchema,
        expectedStatus: statusSchema,
      })
    )
    .mutation(async ({ ctx, input }) => {
      reviewBrowser(ctx, input.browserId);
      await withBilling(ctx, async (tx) => {
        await lockPartner(tx, input.id, ctx.session.user.id);
        const [changed] = await tx
          .update(saasAffiliates)
          .set({ status: input.status, updatedAt: new Date() })
          .where(
            and(
              eq(saasAffiliates.id, input.id),
              eq(saasAffiliates.status, input.expectedStatus)
            )
          )
          .returning({ id: saasAffiliates.id });
        if (!changed) throw new TRPCError({ code: 'CONFLICT' });
        await tx.insert(cmsAuditLog).values({
          userId: ctx.session.user.id,
          action: 'affiliate.updateStatus',
          entityType: 'affiliate',
          entityId: input.id,
          metadata: {
            previousStatus: input.expectedStatus,
            status: input.status,
          },
        });
      });

      return { success: true };
    }),

  /** Update commission percentage */
  updateCommission: affiliateAdminProcedure
    .input(
      partnerEdit.extend({
        commissionPercent: rate,
        expectedCommissionPercent: rate,
      })
    )
    .mutation(async ({ ctx, input }) => {
      reviewBrowser(ctx, input.browserId);
      await withBilling(ctx, async (tx) => {
        await lockPartner(tx, input.id, ctx.session.user.id);
        const [changed] = await tx
          .update(saasAffiliates)
          .set({
            commissionPercent: input.commissionPercent,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(saasAffiliates.id, input.id),
              eq(
                saasAffiliates.commissionPercent,
                input.expectedCommissionPercent
              ),
              sql`${saasAffiliates.status} in ('active','suspended')`
            )
          )
          .returning({ id: saasAffiliates.id });
        if (!changed) throw new TRPCError({ code: 'CONFLICT' });
        await tx.insert(cmsAuditLog).values({
          userId: ctx.session.user.id,
          action: 'affiliate.updateCommission',
          entityType: 'affiliate',
          entityId: input.id,
          metadata: {
            previousCommissionPercent: input.expectedCommissionPercent,
            commissionPercent: input.commissionPercent,
          },
        });
      });

      return { success: true };
    }),

  /** Affiliate stats for admin dashboard */
  getAffiliateStats: affiliateAdminProcedure.query(async ({ ctx }) => {
    if (!programEnabled()) return null;
    return withBilling(ctx, async (tx) => {
      const [
        [activeResult],
        [totalReferralsResult],
        [convertedResult],
        [totalEarningsResult],
        topAffiliates,
      ] = await Promise.all([
        tx
          .select({ count: sql<number>`count(*)`.as('count') })
          .from(saasAffiliates)
          .where(and(visibleOwner, eq(saasAffiliates.status, 'active'))),
        tx
          .select({
            count:
              sql<number>`coalesce(sum(${saasAffiliates.totalReferrals}), 0)`.as(
                'count'
              ),
          })
          .from(saasAffiliates)
          .where(visibleOwner),
        tx
          .select({ count: sql<number>`count(*)`.as('count') })
          .from(saasReferrals)
          .innerJoin(
            saasAffiliates,
            eq(saasAffiliates.id, saasReferrals.affiliateId)
          )
          .where(and(visibleOwner, eq(saasReferrals.status, 'converted'))),
        tx
          .select({
            total:
              sql<number>`coalesce(sum(${saasAffiliates.totalEarningsCents}), 0)`.as(
                'total'
              ),
          })
          .from(saasAffiliates)
          .where(visibleOwner),
        tx
          .select({
            id: saasAffiliates.id,
            code: saasAffiliates.code,
            commissionPercent: saasAffiliates.commissionPercent,
            totalReferrals: saasAffiliates.totalReferrals,
            totalEarningsCents: saasAffiliates.totalEarningsCents,
            status: saasAffiliates.status,
          })
          .from(saasAffiliates)
          .where(and(visibleOwner, eq(saasAffiliates.status, 'active')))
          .orderBy(desc(saasAffiliates.totalEarningsCents))
          .limit(10),
      ]);

      const totalReferrals = Number(totalReferralsResult?.count ?? 0);
      const converted = Number(convertedResult?.count ?? 0);
      const conversionRate =
        totalReferrals > 0
          ? Math.round((converted / totalReferrals) * 10000) / 100
          : 0;

      return {
        activeAffiliates: Number(activeResult?.count ?? 0),
        totalReferrals,
        convertedReferrals: converted,
        conversionRate,
        totalEarningsCents: Number(totalEarningsResult?.total ?? 0),
        topAffiliates,
      };
    });
  }),
});
