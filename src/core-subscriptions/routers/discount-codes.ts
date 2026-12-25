import {
  deleteUnusedDiscount,
  listDiscounts,
  lockEditableDiscount,
  requireEditableDiscount,
  withDiscountRevision,
} from '../lib/discount-administration';
import {
  discountCatalogue,
  requireCurrentCatalogue,
} from '../lib/discount-catalogue';
import { TRPCError } from '@trpc/server';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { authorizeBillingReview } from '@/core-payments/lib/review-inbox';
import { DiscountType } from '@/core-payments/types/payment';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import {
  defaultDiscount,
  hasIntervalDiscountScope,
  intervalDiscountScope,
  planWideDiscounts,
} from '@/core-subscriptions/lib/discount-scope';
import {
  saasDiscountCodes,
  saasDiscountUsages,
} from '@/core-subscriptions/schema/subscriptions';
import { isDuplicateKeyError } from '@/core/crud/drizzle-utils';
import { createTRPCRouter, sectionProcedure } from '@/server/trpc';

const billingProcedure = sectionProcedure('billing').meta({ mcp: false });
const displayedBrowser = z.string().min(1).max(128);
async function withDiscountStaff<T>(
  ctx: Parameters<typeof authorizeBillingReview>[1],
  browser: string | undefined,
  work: (
    tx: Parameters<typeof authorizeBillingReview>[0],
    browserId: string
  ) => Promise<T>
) {
  return ctx.db.transaction(async (tx) => {
    const browserId = await authorizeBillingReview(tx, ctx, browser);
    const result = await work(tx, browserId);
    await authorizeBillingReview(tx, ctx, browserId);
    return result;
  });
}
const planDiscounts = z
  .union([intervalDiscountScope, planWideDiscounts])
  .nullable();

const discountFields = z.object({
  code: z
    .string()
    .trim()
    .min(1)
    .max(50)
    .transform((v) => v.toUpperCase())
    .pipe(z.string().max(50)),
  isActive: z.boolean(),
  discountType: z.nativeEnum(DiscountType),
  discountValue: z.number().int().min(0).max(100_000_00).nullable(),
  trialDays: z.number().int().min(1).max(365).nullable(),
  trialPriceCents: z.number().int().min(0).max(100_000_00).nullable(),
  planSpecificDiscounts: planDiscounts,
  maxUses: z.number().int().min(1).max(2147483647).nullable(),
  maxUsesPerUser: z.number().int().min(1).max(100),
  validFrom: z.coerce.date().nullable(),
  validUntil: z.coerce.date().nullable(),
  timeLimitHours: z.number().int().min(1).max(8760).nullable(),
});

// Creation defaults must not be evaluated when changing a single field.
export const createDiscount = discountFields.extend({
  isActive: discountFields.shape.isActive.default(true),
  discountValue: discountFields.shape.discountValue.default(null),
  trialDays: discountFields.shape.trialDays.default(null),
  trialPriceCents: discountFields.shape.trialPriceCents.default(null),
  planSpecificDiscounts:
    discountFields.shape.planSpecificDiscounts.default(null),
  maxUses: discountFields.shape.maxUses.default(null),
  maxUsesPerUser: discountFields.shape.maxUsesPerUser.default(1),
  validFrom: discountFields.shape.validFrom.default(null),
  validUntil: discountFields.shape.validUntil.default(null),
  timeLimitHours: discountFields.shape.timeLimitHours.default(null),
});

export const updateDiscount = discountFields.partial().extend({ id: z.uuid() });

const expectedRevision = z.string().regex(/^[a-f0-9]{64}$/);

function requireValidTerms(
  row: Pick<
    typeof saasDiscountCodes.$inferSelect,
    | 'discountValue'
    | 'discountType'
    | 'trialDays'
    | 'trialPriceCents'
    | 'planSpecificDiscounts'
    | 'validFrom'
    | 'validUntil'
    | 'isActive'
  >
) {
  if (!row.isActive) return;
  if (row.validFrom && row.validUntil && row.validUntil <= row.validFrom)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'The end date must be after the start date.',
    });
  if (
    hasIntervalDiscountScope(row.planSpecificDiscounts)
      ? !intervalDiscountScope.safeParse(row.planSpecificDiscounts).success
      : !defaultDiscount(row) ||
        (row.planSpecificDiscounts !== null &&
          !planWideDiscounts.safeParse(row.planSpecificDiscounts).success)
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        'Review the discount price and trial terms before enabling this code.',
    });
}

function discountWriteError(error: unknown): never {
  if (isDuplicateKeyError(error))
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'A discount code with this code already exists',
    });
  throw error;
}

function currentCatalogue() {
  return discountCatalogue(getSubscriptionsDeps().getPlans());
}
export const discountCodesRouter = createTRPCRouter({
  catalogue: billingProcedure.query(({ ctx }) =>
    withDiscountStaff(ctx, undefined, async (_tx, browserId) => ({
      ...currentCatalogue(),
      browserId,
    }))
  ),
  list: billingProcedure.query(({ ctx }) =>
    withDiscountStaff(ctx, undefined, async (tx, browserId) => ({
      browserId,
      codes: await listDiscounts(tx),
    }))
  ),

  get: billingProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(({ ctx, input }) =>
      withDiscountStaff(ctx, undefined, async (tx) => {
        const [code] = await tx
          .select()
          .from(saasDiscountCodes)
          .where(eq(saasDiscountCodes.id, input.id))
          .limit(1);

        if (!code) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Discount code not found',
          });
        }
        return withDiscountRevision(code);
      })
    ),

  create: billingProcedure
    .input(
      createDiscount.extend({
        browserId: displayedBrowser,
        expectedCatalogue: expectedRevision.optional(),
      })
    )
    .mutation(({ ctx, input: { browserId, expectedCatalogue, ...input } }) =>
      withDiscountStaff(ctx, browserId, async (tx) => {
        requireEditableDiscount(input);
        if (hasIntervalDiscountScope(input.planSpecificDiscounts))
          requireCurrentCatalogue(
            currentCatalogue(),
            expectedCatalogue,
            input.planSpecificDiscounts
          );
        requireValidTerms(input);
        const [code] = await tx
          .insert(saasDiscountCodes)
          .values(input)
          .returning();
        if (!code)
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Could not create the discount code.',
          });
        return withDiscountRevision(code);
      }).catch(discountWriteError)
    ),

  update: billingProcedure
    .input(
      updateDiscount.extend({
        browserId: displayedBrowser,
        expectedRevision,
        expectedCatalogue: expectedRevision.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const {
        id,
        browserId,
        expectedRevision: revision,
        expectedCatalogue,
        ...data
      } = input;
      return withDiscountStaff(ctx, browserId, async (tx) => {
        const original = await lockEditableDiscount(
          tx,
          id,
          data.maxUses,
          revision
        );
        const merged = { ...original, ...data };
        requireValidTerms(merged);
        if (
          hasIntervalDiscountScope(original.planSpecificDiscounts) !==
          hasIntervalDiscountScope(merged.planSpecificDiscounts)
        )
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Create a separate code to change interval eligibility.',
          });
        if (
          hasIntervalDiscountScope(merged.planSpecificDiscounts) &&
          (data.planSpecificDiscounts !== undefined ||
            (merged.isActive && !original.isActive))
        )
          requireCurrentCatalogue(
            currentCatalogue(),
            expectedCatalogue,
            merged.planSpecificDiscounts
          );
        if (data.code !== undefined)
          requireEditableDiscount({ id, code: data.code });
        const [code] = await tx
          .update(saasDiscountCodes)
          .set({ ...data, updatedAt: new Date() })
          .where(eq(saasDiscountCodes.id, id))
          .returning();

        if (!code) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Discount code not found',
          });
        }
        return withDiscountRevision(code);
      }).catch(discountWriteError);
    }),

  delete: billingProcedure
    .input(
      z.object({ browserId: displayedBrowser, id: z.uuid(), expectedRevision })
    )
    .mutation(async ({ ctx, input }) => {
      await withDiscountStaff(ctx, input.browserId, (tx) =>
        deleteUnusedDiscount(tx, input.id, input.expectedRevision)
      );
      return { success: true };
    }),

  getUsageStats: billingProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(({ ctx, input }) =>
      withDiscountStaff(ctx, undefined, async (tx) => {
        const [stats] = await tx
          .select({
            totalUses: sql<number>`count(*)`.as('total_uses'),
            completedUses: sql<number>`count(${saasDiscountUsages.usedAt})`.as(
              'completed_uses'
            ),
            uniqueUsers:
              sql<number>`count(distinct ${saasDiscountUsages.userId})`.as(
                'unique_users'
              ),
          })
          .from(saasDiscountUsages)
          .where(eq(saasDiscountUsages.discountCodeId, input.id));

        return stats ?? { totalUses: 0, completedUses: 0, uniqueUsers: 0 };
      })
    ),
});
