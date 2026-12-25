import {
  acquisitionDates,
  acquisitionInput,
  acquisitionReport,
  staffAttribution,
} from '../lib/acquisition-report';
import { authorizeAffiliateReview } from '../lib/commission-review';
import { and, count, desc, eq, gte, isNotNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';

import { saasUserAcquisitions } from '@/core-affiliates/schema/attributions';
import { paginatedResult, parsePagination } from '@/core/crud/admin-crud';
import { MAX_PAGE } from '@/core/crud/router-schemas';
import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { user } from '@/server/db/schema/auth';
import { createTRPCRouter, sectionProcedure } from '@/server/trpc';

const billingProcedure = sectionProcedure('billing').meta({ mcp: false });
const active = userWritableCondition(sql`${user.id}`);

export const attributionsRouter = createTRPCRouter({
  // ─── Distinct values for filter dropdowns ─────────────────────────
  distinctValues: billingProcedure.query(async ({ ctx }) =>
    ctx.db.transaction(async (tx) => {
      await authorizeAffiliateReview(tx, ctx);
      const [sources, mediums, campaigns, refCodes] = await Promise.all([
        tx
          .selectDistinct({ value: staffAttribution.utmSource })
          .from(saasUserAcquisitions)
          .innerJoin(user, eq(user.id, saasUserAcquisitions.userId))
          .where(and(active, isNotNull(staffAttribution.utmSource)))
          .orderBy(staffAttribution.utmSource)
          .limit(200),
        tx
          .selectDistinct({ value: staffAttribution.utmMedium })
          .from(saasUserAcquisitions)
          .innerJoin(user, eq(user.id, saasUserAcquisitions.userId))
          .where(and(active, isNotNull(staffAttribution.utmMedium)))
          .orderBy(staffAttribution.utmMedium)
          .limit(200),
        tx
          .selectDistinct({ value: staffAttribution.utmCampaign })
          .from(saasUserAcquisitions)
          .innerJoin(user, eq(user.id, saasUserAcquisitions.userId))
          .where(and(active, isNotNull(staffAttribution.utmCampaign)))
          .orderBy(staffAttribution.utmCampaign)
          .limit(200),
        tx
          .selectDistinct({ value: staffAttribution.refCode })
          .from(saasUserAcquisitions)
          .innerJoin(user, eq(user.id, saasUserAcquisitions.userId))
          .where(and(active, isNotNull(staffAttribution.refCode)))
          .orderBy(staffAttribution.refCode)
          .limit(200),
      ]);
      await authorizeAffiliateReview(tx, ctx);
      return {
        sources: sources.flatMap((r) => (r.value === null ? [] : [r.value])),
        mediums: mediums.flatMap((r) => (r.value === null ? [] : [r.value])),
        campaigns: campaigns.flatMap((r) =>
          r.value === null ? [] : [r.value]
        ),
        refCodes: refCodes.flatMap((r) => (r.value === null ? [] : [r.value])),
      };
    })
  ),

  // ─── Attribution breakdown by dimension ───────────────────────────
  breakdown: billingProcedure
    .input(acquisitionInput)
    .query(({ ctx, input }) => acquisitionReport(ctx, input)),

  // ─── Paginated attribution list (for admin user list integration) ──
  list: billingProcedure
    .input(
      z
        .object({
          utmSource: z.string().max(255).optional(),
          utmMedium: z.string().max(255).optional(),
          utmCampaign: z.string().max(500).optional(),
          refCode: z.string().max(255).optional(),
          ...acquisitionDates,
          page: z.number().int().min(1).max(MAX_PAGE).default(1),
          pageSize: z.number().int().min(1).max(100).default(25),
        })
        .refine((q) => !q.startDate || !q.endDate || q.startDate <= q.endDate)
    )
    .query(async ({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        await authorizeAffiliateReview(tx, ctx);
        const { page, pageSize, offset } = parsePagination(input);

        const conditions = [active];
        if (input.utmSource)
          conditions.push(eq(staffAttribution.utmSource, input.utmSource));
        if (input.utmMedium)
          conditions.push(eq(staffAttribution.utmMedium, input.utmMedium));
        if (input.utmCampaign)
          conditions.push(eq(staffAttribution.utmCampaign, input.utmCampaign));
        if (input.refCode)
          conditions.push(eq(staffAttribution.refCode, input.refCode));
        if (input.startDate)
          conditions.push(
            gte(saasUserAcquisitions.capturedAt, new Date(input.startDate))
          );
        if (input.endDate)
          conditions.push(
            lt(
              saasUserAcquisitions.capturedAt,
              new Date(Date.parse(input.endDate) + 86400000)
            )
          );

        const where = and(...conditions);

        const [items, [countRow]] = await Promise.all([
          tx
            .select({
              id: saasUserAcquisitions.id,
              userId: saasUserAcquisitions.userId,

              refCode: staffAttribution.refCode,
              utmSource: staffAttribution.utmSource,
              utmMedium: staffAttribution.utmMedium,
              utmCampaign: staffAttribution.utmCampaign,

              capturedAt: saasUserAcquisitions.capturedAt,
            })
            .from(saasUserAcquisitions)
            .innerJoin(user, eq(user.id, saasUserAcquisitions.userId))
            .where(where)
            .orderBy(
              desc(saasUserAcquisitions.capturedAt),
              desc(saasUserAcquisitions.id)
            )
            .offset(offset)
            .limit(pageSize),
          tx
            .select({ count: count() })
            .from(saasUserAcquisitions)
            .innerJoin(user, eq(user.id, saasUserAcquisitions.userId))
            .where(where),
        ]);

        await authorizeAffiliateReview(tx, ctx);
        return paginatedResult(items, countRow?.count ?? 0, page, pageSize);
      })
    ),
});
