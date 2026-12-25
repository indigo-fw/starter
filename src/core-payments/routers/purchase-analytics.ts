import { getPaymentsDeps } from '../deps';
import { resolvePurchaseAnalyticsRequest } from '../lib/purchase-analytics-request';
import {
  capturePurchaseAttribution,
  recordPurchaseAnalyticsConsent,
} from '../lib/purchase-attribution';
import {
  purchaseAnalyticsConsents as consents,
  checkoutAnalyticsOrigins as origins,
} from '../lib/purchase-attribution-record';
import type { PurchaseBrowserConsent } from '../types/purchase-browser';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { createTRPCRouter, protectedProcedure } from '@/server/trpc';

export const purchaseAnalyticsRouter = createTRPCRouter({
  consent: protectedProcedure
    .meta({ mcp: false })
    .query(async ({ ctx }): Promise<PurchaseBrowserConsent> => {
      const context = await resolvePurchaseAnalyticsRequest(
        { userId: ctx.session.user.id, headers: ctx.headers, site: ctx.site },
        false
      );
      if (!context) return { enabled: false as const };
      const [row] = await ctx.db
        .select()
        .from(consents)
        .where(
          and(
            eq(consents.userId, ctx.session.user.id),
            eq(consents.deploymentId, context.deploymentId),
            eq(consents.siteId, context.siteId),
            userWritableCondition(ctx.session.user.id)
          )
        )
        .limit(1);
      const policySha256 = createHash('sha256')
        .update(
          JSON.stringify([
            context.policy.version,
            [...context.policy.categories].sort(),
          ])
        )
        .digest('hex');
      return {
        enabled: true as const,
        actorId: ctx.session.user.id,
        measurementId: context.measurementId,
        policy: context.policy,
        revision: row?.revision ?? null,
        status:
          row?.measurementId === context.measurementId &&
          row.policySha256 === policySha256
            ? row.status
            : 'unknown',
      };
    }),
  recordConsent: protectedProcedure
    .meta({ mcp: false })
    .input(
      z
        .object({
          expectedActorId: z.string().uuid(),
          expectedPolicy: z
            .object({
              version: z.string().min(1).max(80),
              categories: z.array(z.string().min(1).max(64)).min(1).max(20),
            })
            .strict(),
          commandId: z.string().uuid(),
          expectedRevision: z.string().uuid().nullable(),
          status: z.enum(['granted', 'denied']),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      const context = await resolvePurchaseAnalyticsRequest(
        { userId: ctx.session.user.id, headers: ctx.headers, site: ctx.site },
        true
      );
      if (!context)
        throw new TRPCError({
          code: 'NOT_IMPLEMENTED',
          message: 'Purchase analytics is not configured',
        });
      if (input.expectedActorId !== ctx.session.user.id)
        throw new TRPCError({
          code: 'FORBIDDEN',
          message:
            'Purchase analytics account changed; review your choice again',
        });
      if (
        input.status === 'granted' &&
        (input.expectedPolicy.version !== context.policy.version ||
          input.expectedPolicy.categories.length !==
            context.policy.categories.length ||
          new Set(input.expectedPolicy.categories).size !==
            context.policy.categories.length ||
          !context.policy.categories.every((category) =>
            input.expectedPolicy.categories.includes(category)
          ))
      )
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message:
            'Purchase analytics policy changed; review your choice again',
        });
      return recordPurchaseAnalyticsConsent(ctx.db, {
        commandId: input.commandId,
        expectedRevision: input.expectedRevision,
        status: input.status,
        scope: {
          userId: ctx.session.user.id,
          deploymentId: context.deploymentId,
          siteId: context.siteId,
          measurementId: context.measurementId,
        },
        policy: context.policy,
      });
    }),
  captureCheckout: protectedProcedure
    .meta({ mcp: false })
    .input(
      z
        .object({
          checkoutId: z.string().uuid(),
          kind: z.enum(['subscription', 'token_pack', 'store_order']),
          consentRevision: z.string().uuid(),
          clientId: z.string().regex(/^[1-9]\d{0,19}\.[1-9]\d{0,19}$/),
          sessionId: z.string().regex(/^[1-9]\d{0,15}$/),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      const context = await resolvePurchaseAnalyticsRequest(
        { userId: ctx.session.user.id, headers: ctx.headers, site: ctx.site },
        true
      );
      const authorize = getPaymentsDeps().purchaseAnalytics?.authorizeCheckout;
      if (!context || !authorize)
        throw new TRPCError({
          code: 'NOT_IMPLEMENTED',
          message: 'Purchase capture is not configured',
        });
      const conditions = and(
        eq(origins.checkoutId, input.checkoutId),
        eq(origins.checkoutKind, input.kind),
        eq(origins.userId, ctx.session.user.id),
        eq(origins.deploymentId, context.deploymentId),
        eq(origins.siteId, context.siteId),
        eq(origins.requestOrigin, context.requestOrigin),
        eq(origins.measurementId, context.measurementId)
      );
      const [origin] = await ctx.db
        .select({ organizationId: origins.organizationId })
        .from(origins)
        .where(conditions)
        .limit(1);
      if (!origin)
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Checkout capture is unavailable',
        });
      const result = await capturePurchaseAttribution(
        ctx.db,
        {
          scope: {
            userId: ctx.session.user.id,
            deploymentId: context.deploymentId,
            siteId: context.siteId,
            measurementId: context.measurementId,
            organizationId: origin.organizationId,
            checkoutId: input.checkoutId,
            checkoutKind: input.kind,
          },
          consentRevision: input.consentRevision,
          policy: context.policy,
          clientId: input.clientId,
          sessionId: input.sessionId,
        },
        async (tx, scope) => {
          const [stillOwned] = await tx
            .select({ organizationId: origins.organizationId })
            .from(origins)
            .where(conditions)
            .limit(1)
            .for('share');
          return (
            stillOwned?.organizationId === scope.organizationId &&
            (await authorize(tx, scope))
          );
        }
      );
      return {
        status: result.status,
        ...('reason' in result ? { reason: result.reason } : {}),
      };
    }),
});
