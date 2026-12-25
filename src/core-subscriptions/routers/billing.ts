import { assertCheckoutAllowed } from '../lib/account-policy';
import { billingHistory, billingPage } from '../lib/billing-history';
import {
  verifyBillingSummary,
  withPersonalDiscount,
} from '../lib/billing-summary';
import {
  configuredProvider,
  getCheckoutProvider,
  prepareMembershipCheckout,
} from '../lib/checkout-provider';
import {
  listCheckoutReviews,
  reconcileCheckout,
} from '../lib/checkout-reconciliation';
import {
  checkPortal,
  closeUnpaidCardPage,
  releaseCheckout,
  releasePortal,
  requireCheckoutBrowser,
  resumeCheckout,
  unpaidCardPage,
} from '../lib/checkout-resume';
import {
  readBillingAccount,
  readCustomerBillingState,
  requireBillingAdmin,
} from '../lib/customer-billing-state';
import { cancelExistingMembershipFromBrowser } from '../lib/existing-billing-browser';
import { startFreeTrial } from '../lib/free-trial';
import {
  decideMembership,
  decisionSchema,
  localDecisionsEnabled,
  membershipTerms,
} from '../lib/membership-decisions';
import { membershipHistory } from '../lib/membership-history';
import {
  billingIntervalMonths,
  getPlanIntervalPrice,
  isBillingInterval,
} from '../lib/plan-interval';
import {
  adjustWallet,
  reviewStaffWallet,
  staffCredit,
  staffDebit,
  staffWalletInput,
} from '../lib/staff-wallet';
import {
  createSubscriptionCheckout,
  createTokenPackCheckout,
} from '../lib/subscription-checkout';
import { walletEntries, walletPage } from '../lib/wallet-history';
import { cardCheckoutRouter } from './card-checkout';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';

import { maskedCards } from '@/core-payments/lib/masked-cards';
import {
  isPrimaryBiller,
  paymentMode,
  paymentNotice,
  paymentRefusal,
} from '@/core-payments/lib/payment-mode';
import {
  authorizeBillingReview,
  decisionInput,
  inboxInput,
  paymentInbox,
  reviewPaymentNotice,
} from '@/core-payments/lib/review-inbox';
import { getTransaction } from '@/core-payments/lib/transaction-service';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import {
  getBillingConfig,
  getTokenPack,
} from '@/core-subscriptions/lib/billing-config';
import { summarizeDiscount } from '@/core-subscriptions/lib/discount-administration';
import {
  packDiscountScope,
  packPrice,
  quoteDiscountCode,
} from '@/core-subscriptions/lib/discount-quote';
import {
  applyDiscount,
  getActiveDiscount,
  removeDiscount,
  validateCode,
} from '@/core-subscriptions/lib/discount-service';
import { getEntitlementSubscription } from '@/core-subscriptions/lib/subscription-access';
import { getSubscription } from '@/core-subscriptions/lib/subscription-service';
import { getTokenBalanceRecord } from '@/core-subscriptions/lib/token-service';
import {
  saasDiscountCodes,
  saasSubscriptions,
} from '@/core-subscriptions/schema/subscriptions';
import { BillingCheckoutKind } from '@/core-subscriptions/types/checkout';
import { paginatedResult, parsePagination } from '@/core/crud/admin-crud';
import { MAX_PAGE } from '@/core/crud/router-schemas';
import { personalErasureRequestedAt } from '@/core/lib/analytics/personal-erasure';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import { logAudit } from '@/core/lib/infra/audit';
import { getStats as getCachedStats } from '@/core/lib/infra/stats-cache';
import { paymentCurrency } from '@/core/lib/payment-currency';
// app-url-runtime, not app-url: appRouter is reachable from Bun-direct code
// (MCP discovery), where the 'server-only' guard in app-url.ts would throw.
import { getServerAppUrl } from '@/lib/app-url-runtime';
import { user as _user } from '@/server/db/schema/auth';
import { organization } from '@/server/db/schema/organization';
import {
  createTRPCRouter,
  protectedProcedure,
  sectionProcedure,
} from '@/server/trpc';

const billingAdminProcedure = sectionProcedure('billing');

// Reports use UTC timestamp columns. Preserve up to six fractional digits.
const reportTime = z
  .string()
  .max(27)
  .datetime()
  .refine((value) => !value.startsWith('0000-') && !/\.\d{7,}/.test(value));
function orderedPeriod({ from, to }: { from?: string; to?: string }) {
  function key(time: string) {
    const [whole, fraction = ''] = time.slice(0, -1).split('.');
    return (
      (whole?.length === 16 ? whole + ':00' : whole) +
      '.' +
      fraction.padEnd(6, '0')
    );
  }
  return !from || !to || key(from) <= key(to);
}
const personalErasureAt = personalErasureRequestedAt(
  saasSubscriptions.organizationId
);
const personalErasure = sql<boolean>`(${personalErasureAt} IS NOT NULL)`;
const erasureRequestedAt = sql<
  string | null
>`to_char(${personalErasureAt},'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const erasureReview = sql<boolean>`(${saasSubscriptions.providerId}<>'trial' AND ${personalErasure})`;
const reportName = sql<
  string | null
>`CASE WHEN ${personalErasure} THEN NULL ELSE ${organization.name} END`;
function organizationSearch(raw?: string) {
  const search = raw?.trim();
  return search
    ? sql`(${saasSubscriptions.organizationId}=${search} OR ${saasSubscriptions.id}=${search} OR
        (NOT ${personalErasure} AND exists(select 1 from ${organization} where ${organization.id}=${saasSubscriptions.organizationId} and strpos(lower(${organization.name}),lower(${search}))>0)))`
    : undefined;
}
async function readBillingReport<T>(
  ctx: Parameters<typeof authorizeBillingReview>[1],
  read: (tx: Parameters<typeof authorizeBillingReview>[0]) => Promise<T>
) {
  return ctx.db.transaction(
    async (tx) => {
      const sid = await authorizeBillingReview(tx, ctx);
      const result = await read(tx);
      await authorizeBillingReview(tx, ctx, sid);
      return result;
    },
    { isolationLevel: 'repeatable read' }
  );
}

/**
 * Procedures that only exist for recurring plans — gated by construction so
 * a tokens-only install can never reach checkout, renewal, the provider
 * portal, or subscription discount codes (also via MCP tool calls).
 */
const subscriptionProcedure = protectedProcedure.use(({ next }) => {
  if (getBillingConfig().mode === 'tokens') {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'This site uses token-based billing — subscriptions are disabled',
    });
  }
  return next();
});

function assertBillingEnabled(): void {
  if (!getSubscriptionsDeps().isBillingEnabled?.()) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Billing is not configured',
    });
  }
}

/**
 * Checkout redirect URLs. Uses getServerAppUrl() — NEXT_PUBLIC_APP_URL is
 * inlined at build time and yields localhost URLs on pre-built images.
 */
function checkoutReturnUrls(
  page: string,
  successQuery: string,
  checkoutId?: string
): { successUrl: string; cancelUrl: string } {
  const appUrl = getServerAppUrl();
  return {
    successUrl: `${appUrl}${page}?${successQuery}${checkoutId ? '&checkout=' + checkoutId : ''}`,
    cancelUrl: `${appUrl}${page}?canceled=true${checkoutId ? '&checkout=' + checkoutId : ''}`,
  };
}

// The browser reports what the customer saw. Server catalogue values always determine payment.
const displayedPrice = z.strictObject({
  account: z.string().min(1).max(128),
  priceCents: z.number().int().min(0).max(2147483647),
  currency: z
    .string()
    .regex(/^[A-Za-z]{3}$/)
    .transform((v) => v.toLowerCase()),
});
const membershipQuote = displayedPrice.extend({ recurring: z.boolean() });
const packQuote = displayedPrice.extend({
  tokens: z.number().int().positive().max(2147483647),
});
function checkAccount(
  orgId: string,
  quote: z.infer<typeof displayedPrice> | undefined
) {
  if (quote && quote.account !== orgId)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Billing account changed. Refresh billing to continue.',
    });
}
function checkDisplayedTerms(
  quote:
    z.infer<typeof membershipQuote> | z.infer<typeof packQuote> | undefined,
  currency: string,
  price: number,
  benefit: boolean | number
) {
  if (
    quote &&
    (quote.currency !== currency ||
      quote.priceCents !== price ||
      ('tokens' in quote ? quote.tokens : quote.recurring) !== benefit)
  )
    throw new TRPCError({
      code: 'CONFLICT',
      message:
        'The payment terms changed. Refresh billing to review the current offer.',
    });
}
/** A membership bought with a test payment has no monthly value. */
const realMembership = sql`NOT EXISTS(SELECT 1 FROM public.saas_payment_transactions t
  WHERE t.organization_id=${saasSubscriptions.organizationId} AND t.raw_request->>'test'='true'
    AND ${saasSubscriptions.providerSubscriptionId}=t.provider_id||':'||t.id)`;

export const billingRouter = createTRPCRouter({
  /** Billing mode + purchasable token packs, for mode-aware billing UI */
  getBillingConfig: protectedProcedure.query(() => {
    const config = getBillingConfig();
    return {
      mode: config.mode,
      tokenPacks: config.tokenPacks ?? [],
      paymentNotice: paymentNotice(),
      ...(localDecisionsEnabled() ? { localDecisions: true } : {}),
    };
  }),

  getPlans: protectedProcedure.query(() => {
    return getSubscriptionsDeps()
      .getPlans()
      .map(({ providerPrices: _pp, ...plan }) => plan);
  }),

  getProviders: protectedProcedure.query(() => {
    return getSubscriptionsDeps().getEnabledProviders?.() ?? [];
  }),

  /** Card page of a provider that hands the browser its own card tokens. */
  card: cardCheckoutRouter,

  resumeCheckout: protectedProcedure
    .meta({ mcp: false })
    .input(z.object({ checkoutId: z.string().uuid() }).strict())
    .mutation(({ ctx, input }) => resumeCheckout(ctx, input.checkoutId)),

  getCustomerBillingState: protectedProcedure
    .meta({ mcp: false })
    .query(async ({ ctx }) => {
      const account = await readBillingAccount(ctx);
      await verifyBillingSummary(ctx, account);
      const result = await readCustomerBillingState(ctx);
      if (
        result.accountId !== account.orgId ||
        result.canManage !== account.canManage
      )
        throw new TRPCError({ code: 'FORBIDDEN' });
      await verifyBillingSummary(ctx, account);
      return result;
    }),

  membershipTerms: subscriptionProcedure
    .meta({ mcp: false })
    .query(async ({ ctx }) => {
      if (!localDecisionsEnabled() || isImpersonation(ctx.session.session))
        return null;
      const organizationId = await requireBillingAdmin(ctx);
      return membershipTerms(ctx.db, {
        browserId: requireCheckoutBrowser(ctx),
        userId: ctx.session.user.id,
        organizationId,
      });
    }),
  decideMembership: subscriptionProcedure
    .meta({ mcp: false })
    .input(decisionSchema)
    .mutation(async ({ ctx, input }) => {
      if (!localDecisionsEnabled() || isImpersonation(ctx.session.session))
        throw new TRPCError({ code: 'FORBIDDEN' });
      const organizationId = await requireBillingAdmin(ctx);
      return decideMembership(
        ctx.db,
        {
          userId: ctx.session.user.id,
          organizationId,
          browserId: requireCheckoutBrowser(ctx),
        },
        input
      );
    }),
  cancelExistingMembership: protectedProcedure
    .meta({ mcp: false })
    .input(
      z
        .object({
          requestId: z.string().uuid(),
          account: z.string().uuid(),
          browserId: z.string().min(1).max(128),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      const sessionId = requireCheckoutBrowser(ctx),
        organizationId = await requireBillingAdmin(ctx),
        adapter = getSubscriptionsDeps().existingBiller;
      if (!adapter)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Existing billing cancellation is not configured',
        });
      return cancelExistingMembershipFromBrowser(
        ctx.db,
        { organizationId, userId: ctx.session.user.id },
        input,
        sessionId,
        adapter
      );
    }),

  getSubscription: protectedProcedure
    .meta({ mcp: false })
    .query(async ({ ctx }) => {
      const account = await readBillingAccount(ctx);
      await verifyBillingSummary(ctx, account);
      const sub = await getSubscription(account.orgId);
      await verifyBillingSummary(ctx, account);
      if (!sub) return { planId: 'free', status: 'active' as const };
      return {
        id: sub.id,
        planId: sub.planId,
        status: sub.status,
        interval: sub.interval,
        currentPeriodStart: sub.currentPeriodStart,
        currentPeriodEnd: sub.currentPeriodEnd,
        cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
        trialEnd: sub.trialEnd,
        gracePeriodEndsAt: sub.gracePeriodEndsAt,
      };
    }),

  createCheckoutSession: subscriptionProcedure
    .meta({ mcp: false })
    .use(({ ctx, next }) => {
      requireCheckoutBrowser(ctx);
      return next();
    })
    .input(
      z.object({
        planId: z.string().min(1).max(50),
        interval: z.enum(['monthly', 'quarterly', 'yearly']),
        quote: membershipQuote.optional(),
        providerId: z.string().min(1).max(50).default('stripe'),
        discountCode: z.string().max(50).optional(),
        expectedDiscountId: z.uuid().optional(),
        expectedDiscountPriceCents: z
          .number()
          .int()
          .nonnegative()
          .max(10_000_000)
          .optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertBillingEnabled();

      const orgId = await requireBillingAdmin(ctx);
      checkAccount(orgId, input.quote);
      await assertCheckoutAllowed(orgId);
      const provider = await getCheckoutProvider(
        input.providerId,
        'checkout',
        input.interval
      );
      if ((await requireBillingAdmin(ctx)) !== orgId)
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Billing account changed during provider initialization',
        });
      await assertCheckoutAllowed(orgId);

      // Check interval is allowed for this provider
      if (
        provider.config.allowedIntervals &&
        !provider.config.allowedIntervals.includes(input.interval)
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `${provider.config.name} only supports ${provider.config.allowedIntervals.join(', ')} billing`,
        });
      }

      const plan = getSubscriptionsDeps().getPlan(input.planId);
      if (!plan) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Plan not found' });
      }

      const currency = paymentCurrency(plan.currency);
      const originalPriceCents = getPlanIntervalPrice(plan, input.interval);
      if (originalPriceCents === undefined)
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This billing interval is not configured for the plan',
        });
      checkDisplayedTerms(
        input.quote,
        currency,
        originalPriceCents,
        provider.config.supportsRecurring === true
      );
      let checkoutDiscount:
        | {
            code: string;
            expectedDiscount?: import('@/core-payments/types/payment').DiscountDefinition;
            expectedDiscountId?: string;
            expectedDiscountPriceCents?: number;
          }
        | undefined;
      let finalPriceCents: number | undefined;

      if (
        (input.expectedDiscountPriceCents !== undefined ||
          input.expectedDiscountId !== undefined) &&
        !input.discountCode
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'A discount code is required for this quote',
        });
      }

      // Validate discount code if provided
      if (input.discountCode) {
        const validation = await validateCode(
          input.discountCode,
          ctx.session.user.id,
          input.planId,
          originalPriceCents,
          input.interval,
          undefined,
          (await unpaidCardPage(ctx, orgId))?.id
        );
        if (!validation.valid) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: validation.message ?? 'Invalid discount code',
          });
        }
        if (
          input.expectedDiscountPriceCents !== undefined &&
          validation.finalPriceCents !== input.expectedDiscountPriceCents
        ) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'The offer price changed. Review the current offer before continuing.',
          });
        }
        checkoutDiscount = {
          code: input.discountCode,
          expectedDiscount: validation.discount,
          expectedDiscountId: input.expectedDiscountId,
          expectedDiscountPriceCents: input.expectedDiscountPriceCents,
        };
        finalPriceCents = validation.finalPriceCents ?? undefined;
      }

      const reviewedPlan = {
        priceCents: originalPriceCents,
        currency,
        recurring: provider.config.supportsRecurring === true,
        allowance: plan.monthlyTokens ?? 0,
        providerPrice:
          plan.providerPrices?.[input.providerId]?.[input.interval],
      };
      const createCheckout = await prepareMembershipCheckout(provider, {
        planId: input.planId,
        interval: input.interval,
        currency,
        originalPriceCents,
      });
      if (
        provider.prepareSubscriptionCheckout &&
        (await requireBillingAdmin(ctx)) !== orgId
      )
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Billing account changed during price verification',
        });

      const analyticsOrigin =
        await getSubscriptionsDeps().getCheckoutAnalyticsOrigin?.({
          userId: ctx.session.user.id,
          headers: ctx.headers,
          site: ctx.site,
        });
      await closeUnpaidCardPage(ctx, orgId);
      const result = await createSubscriptionCheckout(
        {
          analyticsOrigin,
          reviewedPlan,
          organizationId: orgId,
          browserSessionId: requireCheckoutBrowser(ctx),
          userId: ctx.session.user.id,
          providerId: input.providerId,
          planId: input.planId,
          interval: input.interval,
          currency,
        },
        async (checkoutId, applied, firstCharge) =>
          createCheckout({
            organizationId: orgId,
            ...checkoutReturnUrls(
              '/account/billing',
              'success=true',
              checkoutId
            ),
            discount: applied?.discount,
            finalPriceCents,
            metadata: {
              billingCheckoutId: checkoutId,
              userId: ctx.session.user.id,
              ...(analyticsOrigin && { linkOriginalCheckoutPayment: 'true' }),
              ...(applied && {
                discountUsageId: applied.usageId,
                discountCodeId: applied.discountCodeId,
              }),
              ...(firstCharge && { exactFirstCharge: 'true' }),
            },
          }),
        checkoutDiscount
      );

      return {
        url: await releaseCheckout(ctx, result),
        providerId: result.providerId,
        checkoutId: result.checkoutId,
      };
    }),

  /** A code that opens a trial without a card. Nothing is charged, now or later. */
  startFreeTrial: subscriptionProcedure
    .meta({ mcp: false })
    .input(
      z.strictObject({
        account: z.string().uuid(),
        planId: z.string().min(1).max(50),
        interval: z.enum(['monthly', 'quarterly', 'yearly']),
        code: z.string().min(1).max(50),
        expectedDiscountId: z.uuid().optional(),
      })
    )
    .mutation(async ({ ctx, input: { account, ...input } }) => {
      assertBillingEnabled();
      const browserSessionId = requireCheckoutBrowser(ctx),
        organizationId = await requireBillingAdmin(ctx);
      if (organizationId !== account)
        throw new TRPCError({ code: 'FORBIDDEN' });
      return startFreeTrial({
        ...input,
        organizationId,
        browserSessionId,
        userId: ctx.session.user.id,
      });
    }),

  // Explicit browser request only. Never accept a processor customer identifier from the caller.
  listSavedCards: subscriptionProcedure
    .meta({ mcp: false })
    .use(({ ctx, next }) => {
      requireCheckoutBrowser(ctx);
      return next();
    })
    .input(
      z.strictObject({
        providerId: z.string().regex(/^[a-z][a-z0-9-]{0,49}$/),
        account: z.string().uuid(),
      })
    )
    .mutation(async ({ ctx, input: { account, providerId } }) => {
      const unavailable = () =>
        new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Saved cards unavailable',
        });
      const enabled = () => {
        if (
          !configuredProvider(providerId, 'portal').supportsStoredPaymentMethods
        )
          throw unavailable();
      };
      const orgId = await requireBillingAdmin(ctx);
      if (orgId !== account) throw new TRPCError({ code: 'FORBIDDEN' });
      await assertCheckoutAllowed(orgId, 'portal');
      enabled();
      const provider = await getCheckoutProvider(providerId, 'portal');
      const customer = await checkPortal(ctx, orgId, providerId);
      enabled();
      if (
        !provider.config.supportsStoredPaymentMethods ||
        !provider.config.supportsCustomerPortal ||
        !provider.createPortalSession ||
        !provider.listPaymentMethods ||
        !provider.config.enabled ||
        provider.config.id !== providerId
      )
        throw unavailable();
      let result;
      try {
        result = maskedCards(
          await provider.listPaymentMethods(orgId, customer)
        );
      } catch {
        throw unavailable();
      }
      if ((await getCheckoutProvider(providerId, 'portal')) !== provider)
        throw unavailable();
      await checkPortal(ctx, orgId, providerId, customer);
      enabled();
      if (
        !provider.config.supportsStoredPaymentMethods ||
        !provider.config.supportsCustomerPortal ||
        !provider.config.enabled ||
        provider.config.id !== providerId
      )
        throw unavailable();
      return result;
    }),

  createPortalSession: subscriptionProcedure
    .meta({ mcp: false })
    .use(({ ctx, next }) => {
      requireCheckoutBrowser(ctx);
      return next();
    })
    .input(
      z.strictObject({
        account: z.string().min(1).max(128),
        providerId: z
          .string()
          .regex(/^[a-z][a-z0-9-]{0,49}$/)
          .default('stripe'),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const orgId = await requireBillingAdmin(ctx);
      if (orgId !== input.account) throw new TRPCError({ code: 'FORBIDDEN' });
      await assertCheckoutAllowed(orgId, 'portal');
      const provider = await getCheckoutProvider(input.providerId, 'portal');
      if ((await requireBillingAdmin(ctx)) !== orgId)
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Billing account changed during provider initialization',
        });
      await assertCheckoutAllowed(orgId, 'portal');
      if (!provider.createPortalSession) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Portal session not supported for this provider',
        });
      }

      const customer = await checkPortal(ctx, orgId, input.providerId);
      const unavailable = () =>
        new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Billing portal unavailable',
        });
      const assertCurrent = async () => {
        if (
          (await getCheckoutProvider(input.providerId, 'portal')) !==
            provider ||
          !provider.config.supportsCustomerPortal ||
          !provider.createPortalSession
        )
          throw unavailable();
      };
      await assertCurrent();
      let url: string;
      try {
        url = await provider.createPortalSession(
          orgId,
          `${getServerAppUrl()}/account/billing`,
          customer
        );
      } catch {
        throw unavailable();
      }
      await assertCurrent();
      return releasePortal(ctx, orgId, input.providerId, url, customer);
    }),

  // ─── Discount Code mutations (customer-facing) ───────────────────────────

  /** The prices a code gives, shown before the customer decides. Nothing is reserved. */
  checkDiscountCode: protectedProcedure
    .meta({ mcp: false })
    .input(
      z.strictObject({
        code: z.string().trim().min(1).max(50),
        planIds: z.array(z.string().min(1).max(50)).max(5).default([]),
        packIds: z.array(z.string().min(1).max(50)).max(20).default([]),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { orgId } = await readBillingAccount(ctx);
      const replacedCheckoutId = (await unpaidCardPage(ctx, orgId))?.id;
      return withPersonalDiscount(ctx, (tx) =>
        quoteDiscountCode(tx, {
          ...input,
          userId: ctx.session.user.id,
          replacedCheckoutId,
        })
      );
    }),

  applyDiscountCode: subscriptionProcedure
    .meta({ mcp: false })
    .input(
      z.object({
        code: z.string().min(1).max(50),
        planId: z.string().min(1).max(50),
        interval: z.enum(['monthly', 'quarterly', 'yearly']).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      return withPersonalDiscount(ctx, async (tx) => {
        const plan = getSubscriptionsDeps().getPlan(input.planId);
        if (!plan) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Plan not found' });
        }

        const price = getPlanIntervalPrice(plan, input.interval ?? 'yearly');
        if (price === undefined)
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'This billing interval is not configured for the plan',
          });
        const validation = await validateCode(
          input.code,
          ctx.session.user.id,
          input.planId,
          price,
          input.interval,
          tx
        );

        if (!validation.valid) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: validation.message ?? 'Invalid discount code',
          });
        }

        const { discount } = await applyDiscount(
          input.code,
          ctx.session.user.id,
          input.planId,
          input.interval,
          validation.discount,
          tx
        );
        return { discount, finalPriceCents: validation.finalPriceCents };
      });
    }),

  removeDiscountCode: subscriptionProcedure
    .meta({ mcp: false })
    .mutation(({ ctx }) =>
      withPersonalDiscount(ctx, async (tx) => {
        await removeDiscount(ctx.session.user.id, tx);
        return { success: true };
      })
    ),

  getActiveDiscount: subscriptionProcedure
    .meta({ mcp: false })
    .query(({ ctx }) =>
      withPersonalDiscount(ctx, (tx) =>
        getActiveDiscount(ctx.session.user.id, tx)
      )
    ),

  // ─── Renewal ──────────────────────────────────────────────────────────────

  /** Renew an expired or past_due subscription — creates new checkout */
  renewSubscription: subscriptionProcedure
    .meta({ mcp: false })
    .use(({ ctx, next }) => {
      requireCheckoutBrowser(ctx);
      return next();
    })
    .input(
      z.object({
        planId: z.string().min(1).max(50),
        interval: z.enum(['monthly', 'quarterly', 'yearly']),
        quote: membershipQuote.optional(),
        providerId: z.string().min(1).max(50).default('stripe'),
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertBillingEnabled();

      const orgId = await requireBillingAdmin(ctx);
      checkAccount(orgId, input.quote);
      await assertCheckoutAllowed(orgId);

      const provider = await getCheckoutProvider(
        input.providerId,
        'checkout',
        input.interval
      );
      if ((await requireBillingAdmin(ctx)) !== orgId)
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Billing account changed during provider initialization',
        });
      await assertCheckoutAllowed(orgId);

      if (
        provider.config.allowedIntervals &&
        !provider.config.allowedIntervals.includes(input.interval)
      )
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This billing interval is not supported by the provider',
        });

      const plan = getSubscriptionsDeps().getPlan(input.planId);
      if (!plan) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Plan not found' });
      }

      const currency = paymentCurrency(plan.currency);
      const originalPriceCents = getPlanIntervalPrice(plan, input.interval);
      if (originalPriceCents === undefined)
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This billing interval is not configured for the plan',
        });
      checkDisplayedTerms(
        input.quote,
        currency,
        originalPriceCents,
        provider.config.supportsRecurring === true
      );

      const reviewedPlan = {
        priceCents: originalPriceCents,
        currency,
        recurring: provider.config.supportsRecurring === true,
        allowance: plan.monthlyTokens ?? 0,
        providerPrice:
          plan.providerPrices?.[input.providerId]?.[input.interval],
      };
      const createCheckout = await prepareMembershipCheckout(provider, {
        planId: input.planId,
        interval: input.interval,
        currency,
        originalPriceCents,
      });
      if (
        provider.prepareSubscriptionCheckout &&
        (await requireBillingAdmin(ctx)) !== orgId
      )
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Billing account changed during price verification',
        });

      const analyticsOrigin =
        await getSubscriptionsDeps().getCheckoutAnalyticsOrigin?.({
          userId: ctx.session.user.id,
          headers: ctx.headers,
          site: ctx.site,
        });
      const result = await createSubscriptionCheckout(
        {
          analyticsOrigin,
          reviewedPlan,
          organizationId: orgId,
          browserSessionId: requireCheckoutBrowser(ctx),
          userId: ctx.session.user.id,
          providerId: input.providerId,
          planId: input.planId,
          interval: input.interval,
        },
        async (checkoutId) =>
          createCheckout({
            organizationId: orgId,
            ...checkoutReturnUrls(
              '/account/billing',
              'success=true',
              checkoutId
            ),
            metadata: {
              billingCheckoutId: checkoutId,
              userId: ctx.session.user.id,
              renewal: 'true',
              ...(analyticsOrigin && { linkOriginalCheckoutPayment: 'true' }),
            },
          })
      );

      return {
        url: await releaseCheckout(ctx, result),
        providerId: result.providerId,
        checkoutId: result.checkoutId,
      };
    }),

  // ─── Token pack purchase (customer-facing, one-time payment) ─────────────

  purchaseTokenPack: protectedProcedure
    .meta({ mcp: false })
    .use(({ ctx, next }) => {
      requireCheckoutBrowser(ctx);
      return next();
    })
    .input(
      z.object({
        packId: z.string().min(1).max(50),
        quote: packQuote.optional(),
        providerId: z.string().min(1).max(50).default('stripe'),
        discountCode: z.string().min(1).max(50).optional(),
        expectedDiscountId: z.uuid().optional(),
        expectedDiscountPriceCents: z.number().int().positive().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertBillingEnabled();

      const configuredPack = getTokenPack(input.packId);
      if (!configuredPack) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Token pack not found',
        });
      }

      const pack = { ...configuredPack };
      const orgId = await requireBillingAdmin(ctx);
      checkAccount(orgId, input.quote);
      checkDisplayedTerms(
        input.quote,
        paymentCurrency(pack.currency),
        pack.priceCents,
        pack.tokens
      );
      await assertCheckoutAllowed(orgId, 'checkout', {
        kind: BillingCheckoutKind.TOKEN_PACK,
        userId: ctx.session.user.id,
      });
      const provider = await getCheckoutProvider(input.providerId, 'pack');
      if ((await requireBillingAdmin(ctx)) !== orgId)
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Billing account changed during provider initialization',
        });
      await assertCheckoutAllowed(orgId, 'checkout', {
        kind: BillingCheckoutKind.TOKEN_PACK,
        userId: ctx.session.user.id,
      });

      // One-time pack purchases need both checkout AND webhook routing
      // support — a provider without it would take the payment and never
      // credit the tokens
      if (!provider.config.supportsOneTimePayments) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `${provider.config.name} does not support token pack purchases`,
        });
      }

      let packDiscount:
        Parameters<typeof createTokenPackCheckout>[2] | undefined;
      if (input.discountCode) {
        const checked = await validateCode(
          input.discountCode,
          ctx.session.user.id,
          packDiscountScope(pack.id),
          pack.priceCents,
          undefined,
          undefined,
          (await unpaidCardPage(ctx, orgId))?.id
        );
        const priceCents = checked.valid
          ? packPrice(checked.discount, checked.finalPriceCents)
          : undefined;
        if (priceCents === undefined)
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              checked.message ??
              'This discount code is not available for this purchase',
          });
        if (
          input.expectedDiscountPriceCents !== undefined &&
          input.expectedDiscountPriceCents !== priceCents
        )
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'The offer price changed. Review the current offer before continuing.',
          });
        packDiscount = {
          code: input.discountCode,
          expectedDiscount: checked.discount,
          expectedDiscountId: input.expectedDiscountId,
          priceCents,
        };
      }

      const analyticsOrigin =
        await getSubscriptionsDeps().getCheckoutAnalyticsOrigin?.({
          userId: ctx.session.user.id,
          headers: ctx.headers,
          site: ctx.site,
        });
      await closeUnpaidCardPage(ctx, orgId);
      const result = await createTokenPackCheckout(
        {
          analyticsOrigin,
          organizationId: orgId,
          browserSessionId: requireCheckoutBrowser(ctx),
          userId: ctx.session.user.id,
          providerId: input.providerId,
          pack,
        },
        async (checkoutId, applied) =>
          provider.createCheckout({
            mode: 'payment',
            currency: paymentCurrency(pack.currency),
            finalPriceCents: packDiscount?.priceCents ?? pack.priceCents,
            productName: pack.name.includes(pack.tokens.toLocaleString('en'))
              ? pack.name
              : `${pack.name}: ${pack.tokens.toLocaleString('en')} tokens`,
            ...checkoutReturnUrls(
              '/account/billing',
              'tokens=purchased',
              checkoutId
            ),
            metadata: {
              billingCheckoutId: checkoutId,
              type: 'token_pack',
              packId: pack.id,
              orgId,
              userId: ctx.session.user.id,
              ...(applied && {
                discountUsageId: applied.usageId,
                discountCodeId: applied.discountCodeId,
              }),
            },
          }),
        packDiscount
      );

      return {
        url: await releaseCheckout(ctx, result),
        providerId: result.providerId,
        checkoutId: result.checkoutId,
      };
    }),

  /** Give a card payment back in full. The processor confirms first, then access and tokens follow. */
  refundPayment: billingAdminProcedure
    .meta({ mcp: false })
    .input(z.object({ transactionId: z.uuid() }).strict())
    .mutation(async ({ ctx, input }) => {
      const payment = await getTransaction(input.transactionId);
      const provider =
        payment &&
        (await getSubscriptionsDeps().getProvider?.(payment.providerId));
      if (!payment || !provider?.refund || !provider.renewals)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'This payment is refunded at its processor',
        });
      const result = await provider.refund(payment.id);
      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'payment.refund',
        entityType: 'payment',
        entityId: payment.id,
        metadata: { provider: payment.providerId, status: result.status },
      });
      return { status: result.status };
    }),

  paymentInbox: billingAdminProcedure
    .meta({ mcp: false })
    .input(inboxInput)
    .query(({ ctx, input }) => paymentInbox(ctx, input)),
  reviewPaymentNotice: billingAdminProcedure
    .meta({ mcp: false })
    .input(decisionInput)
    .mutation(({ ctx, input }) => reviewPaymentNotice(ctx, input)),
  listCheckoutReviews: billingAdminProcedure
    .meta({ mcp: false })
    .input(
      z.object({
        page: z.number().int().min(1).max(MAX_PAGE).default(1),
        pageSize: z.number().int().min(1).max(100).default(25),
        includeResolved: z.boolean().default(false),
      })
    )
    .query(({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        const browserId = await authorizeBillingReview(tx, ctx);
        const page = await listCheckoutReviews(input, tx);
        await authorizeBillingReview(tx, ctx, browserId);
        return { ...page, browserId };
      })
    ),
  reconcileCheckout: billingAdminProcedure
    .meta({ mcp: false })
    .input(
      z.strictObject({
        browserId: z.string().min(1).max(128),
        id: z.string().uuid(),
        paymentReference: z
          .string()
          .min(1)
          .max(255)
          .regex(/^[a-zA-Z0-9_:-]+$/)
          .optional(),
        providerReference: z
          .string()
          .min(1)
          .max(255)
          .regex(/^[a-zA-Z0-9_:-]+$/)
          .optional(),
      })
    )
    .mutation(async ({ input: { browserId, ...input }, ctx }) => {
      const result = await reconcileCheckout(
        input,
        ctx.session.user.id,
        async (tx) => {
          if (tx) await authorizeBillingReview(tx, ctx, browserId);
          else
            await ctx.db.transaction((reader) =>
              authorizeBillingReview(reader, ctx, browserId)
            );
        }
      );
      await ctx.db.transaction((tx) =>
        authorizeBillingReview(tx, ctx, browserId)
      );
      return result;
    }),

  // ─── Admin billing stats ─────────────────────────────────────────────────

  getStats: billingAdminProcedure
    .meta({ mcp: false })
    .input(
      z
        .object({
          from: reportTime.optional(),
          to: reportTime.optional(),
        })
        .refine(orderedPeriod)
        .optional()
    )
    .query(async ({ ctx, input }) => {
      const from = input?.from;
      const to = input?.to;
      const browserId = await ctx.db.transaction((tx) =>
        authorizeBillingReview(tx, ctx)
      );
      const cacheKey = `billing:stats:currency-v4:${from ?? 'all'}:${to ?? 'all'}`;

      const totals = await getCachedStats(
        cacheKey,
        async () => {
          // Current plan counts and estimated monthly value cover the same active population.
          // Active subscriptions by plan
          const planDistribution = await ctx.db
            .select({
              planId: saasSubscriptions.planId,
              count: sql<number>`count(*)`.as('count'),
            })
            .from(saasSubscriptions)
            .where(and(eq(saasSubscriptions.status, 'active'), realMembership))
            .groupBy(saasSubscriptions.planId);

          const totalActive = planDistribution.reduce(
            (sum, p) => sum + Number(p.count),
            0
          );

          // MRR calculation — group by plan+provider+priceId to avoid fetching individual rows
          const activeSubGroups = await ctx.db
            .select({
              planId: saasSubscriptions.planId,
              providerId: saasSubscriptions.providerId,
              providerPriceId: saasSubscriptions.providerPriceId,
              interval: saasSubscriptions.interval,
              count: sql<number>`count(*)`.as('count'),
            })
            .from(saasSubscriptions)
            .where(and(eq(saasSubscriptions.status, 'active'), realMembership))
            .groupBy(
              saasSubscriptions.planId,
              saasSubscriptions.providerId,
              saasSubscriptions.providerPriceId,
              saasSubscriptions.interval
            );

          const annualTotals = new Map<string, number>();
          for (const group of activeSubGroups) {
            const plan = getSubscriptionsDeps().getPlan(group.planId);
            if (!plan) continue;
            let interval = isBillingInterval(group.interval)
              ? group.interval
              : ('monthly' as const);
            if (!group.interval) {
              const prices = plan.providerPrices[group.providerId];
              if (
                group.providerPriceId &&
                prices?.quarterly === group.providerPriceId
              )
                interval = 'quarterly';
              else if (
                (group.providerPriceId &&
                  prices?.yearly === group.providerPriceId) ||
                group.providerId === 'nowpayments'
              )
                interval = 'yearly';
            }
            const price = getPlanIntervalPrice(plan, interval);
            if (price === undefined) continue;
            const currency = paymentCurrency(plan.currency);
            const annual =
              (annualTotals.get(currency) ?? 0) +
              price *
                (12 / billingIntervalMonths(interval)) *
                Number(group.count);
            if (!Number.isSafeInteger(annual))
              throw new TRPCError({
                code: 'PRECONDITION_FAILED',
                message: 'Billing reporting limit exceeded',
              });
            annualTotals.set(currency, annual);
          }
          const mrrByCurrency = Array.from(
            annualTotals,
            ([currency, annual]) => ({
              currency,
              cents: Math.round(annual / 12),
            })
          ).sort((a, b) => a.currency.localeCompare(b.currency));
          // Retain the scalar for existing USD-only dashboard consumers.
          const mrr =
            mrrByCurrency.length === 0
              ? 0
              : mrrByCurrency.length === 1 &&
                  mrrByCurrency[0]?.currency === 'usd'
                ? mrrByCurrency[0].cents
                : null;

          // Trialing
          const [trialingResult] = await ctx.db
            .select({ count: sql<number>`count(*)`.as('count') })
            .from(saasSubscriptions)
            .where(eq(saasSubscriptions.status, 'trialing'));

          // Churn metrics
          const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
          const [canceledResult] = await ctx.db
            .select({ count: sql<number>`count(*)`.as('count') })
            .from(saasSubscriptions)
            .where(
              and(
                eq(saasSubscriptions.status, 'canceled'),
                gte(saasSubscriptions.updatedAt, thirtyDaysAgo)
              )
            );

          const [pastDueResult] = await ctx.db
            .select({ count: sql<number>`count(*)`.as('count') })
            .from(saasSubscriptions)
            .where(eq(saasSubscriptions.status, 'past_due'));

          const [unpaidResult] = await ctx.db
            .select({ count: sql<number>`count(*)`.as('count') })
            .from(saasSubscriptions)
            .where(eq(saasSubscriptions.status, 'unpaid'));

          const [totalEverResult] = await ctx.db
            .select({ count: sql<number>`count(*)`.as('count') })
            .from(saasSubscriptions);

          const totalEver = Number(totalEverResult?.count ?? 0);
          const canceledCount = Number(canceledResult?.count ?? 0);
          const churnRate =
            totalEver > 0
              ? Math.round((canceledCount / totalEver) * 10000) / 100
              : 0;

          // Total revenue (via DI — provided by core-payments)
          const deps = getSubscriptionsDeps();
          const revenueByCurrency =
            (await deps.getTransactionRevenue?.('successful', from, to)) ?? [];
          const totalRevenueValue =
            revenueByCurrency.length === 0
              ? 0
              : revenueByCurrency.length === 1 &&
                  revenueByCurrency[0]?.currency === 'usd'
                ? revenueByCurrency[0].cents
                : null;

          // Active discount codes count
          const [discountResult] = await ctx.db
            .select({ count: sql<number>`count(*)`.as('count') })
            .from(saasDiscountCodes)
            .where(eq(saasDiscountCodes.isActive, true));

          return {
            totalActive,
            mrr,
            trialing: Number(trialingResult?.count ?? 0),
            planDistribution: planDistribution.map((p) => ({
              planId: p.planId,
              count: Number(p.count),
            })),
            churn: {
              canceled30d: canceledCount,
              pastDue: Number(pastDueResult?.count ?? 0),
              unpaid: Number(unpaidResult?.count ?? 0),
              totalEver,
              churnRate,
            },
            totalRevenue: totalRevenueValue,
            revenueByCurrency,
            mrrByCurrency,
            activeDiscountCodes: Number(discountResult?.count ?? 0),
          };
        },
        120
      );
      // Buyer names and transaction IDs stay out of the shared statistics cache.
      const recentTransactions =
        (await getSubscriptionsDeps().getRecentTransactions?.(10, from, to)) ??
        [];
      await ctx.db.transaction((tx) =>
        authorizeBillingReview(tx, ctx, browserId)
      );
      return {
        ...totals,
        recentTransactions,
        payments: {
          mode: paymentMode(),
          primaryBiller: isPrimaryBiller(),
          refusal: paymentRefusal(),
        },
      };
    }),

  // ─── Admin: list subscriptions ──────────────────────────────────────────────

  listSubscriptions: billingAdminProcedure
    .meta({ mcp: false })
    .input(
      z
        .object({
          page: z.number().int().min(1).max(MAX_PAGE).default(1),
          pageSize: z.number().int().min(10).max(100).default(20),
          status: z.string().max(30).optional(),
          planId: z.string().max(50).optional(),
          from: reportTime.optional(),
          to: reportTime.optional(),
          search: z.string().max(200).optional(),
          erasureReview: z.boolean().optional(),
        })
        .refine(orderedPeriod)
    )
    .query(({ ctx, input }) =>
      readBillingReport(ctx, async (tx) => {
        const { page, pageSize } = parsePagination(input);
        const conditions = [];
        if (input.erasureReview) conditions.push(erasureReview);
        const reportDate = input.erasureReview
          ? personalErasureAt
          : saasSubscriptions.createdAt;

        // Paid and canceled: the last days in which staff can still win somebody back.
        if (input.status === 'ending')
          conditions.push(
            eq(saasSubscriptions.cancelAtPeriodEnd, true),
            inArray(saasSubscriptions.status, ['active', 'past_due']),
            sql`${saasSubscriptions.currentPeriodEnd} > now() AT TIME ZONE 'UTC'`
          );
        else if (input.status)
          conditions.push(eq(saasSubscriptions.status, input.status));
        if (input.planId) {
          conditions.push(eq(saasSubscriptions.planId, input.planId));
        }
        if (input.from) {
          conditions.push(sql`${reportDate} >= ${input.from}::timestamp`);
        }
        if (input.to) {
          conditions.push(sql`${reportDate} <= ${input.to}::timestamp`);
        }

        const searchCondition = and(
          ...conditions,
          organizationSearch(input.search)
        );
        const [countResult] = await tx
          .select({ count: sql<number>`count(*)`.as('count') })
          .from(saasSubscriptions)
          .where(searchCondition);

        const total = Number(countResult?.count ?? 0);

        const rows = await tx
          .select({
            id: saasSubscriptions.id,
            organizationId: saasSubscriptions.organizationId,
            orgName: reportName,
            erasureReview,
            erasureRequestedAt,
            orgSlug: sql<
              string | null
            >`CASE WHEN ${personalErasure} THEN NULL ELSE ${organization.slug} END`,
            providerId: saasSubscriptions.providerId,
            planId: saasSubscriptions.planId,
            status: saasSubscriptions.status,
            providerPriceId: saasSubscriptions.providerPriceId,
            currentPeriodStart: saasSubscriptions.currentPeriodStart,
            currentPeriodEnd: saasSubscriptions.currentPeriodEnd,
            cancelAtPeriodEnd: saasSubscriptions.cancelAtPeriodEnd,
            trialEnd: saasSubscriptions.trialEnd,
            createdAt: saasSubscriptions.createdAt,
          })
          .from(saasSubscriptions)
          .leftJoin(
            organization,
            eq(saasSubscriptions.organizationId, organization.id)
          )
          .where(searchCondition)
          .orderBy(desc(reportDate), desc(saasSubscriptions.id))
          .limit(pageSize)
          .offset((page - 1) * pageSize);

        return paginatedResult(rows, total, page, pageSize);
      })
    ),

  // ─── Admin: churned subscriptions ──────────────────────────────────────────

  listChurned: billingAdminProcedure
    .meta({ mcp: false })
    .input(
      z
        .object({
          page: z.number().int().min(1).max(MAX_PAGE).default(1),
          pageSize: z.number().int().min(10).max(100).default(20),
          type: z
            .enum(['all', 'canceled', 'past_due', 'unpaid'])
            .default('all'),
          from: reportTime.optional(),
          to: reportTime.optional(),
          search: z.string().max(200).optional(),
          erasureReview: z.boolean().optional(),
        })
        .refine(orderedPeriod)
    )
    .query(({ ctx, input }) =>
      readBillingReport(ctx, async (tx) => {
        const { page, pageSize } = parsePagination(input);
        const churnStatuses =
          input.type === 'all'
            ? ['canceled', 'past_due', 'unpaid']
            : [input.type];

        const baseConditions = [organizationSearch(input.search)];
        if (input.erasureReview) baseConditions.push(erasureReview);
        const reportDate = input.erasureReview
          ? personalErasureAt
          : saasSubscriptions.updatedAt;
        if (input.from)
          baseConditions.push(sql`${reportDate} >= ${input.from}::timestamp`);
        if (input.to)
          baseConditions.push(sql`${reportDate} <= ${input.to}::timestamp`);
        const searchCondition = and(
          ...baseConditions,
          inArray(saasSubscriptions.status, churnStatuses)
        );
        const [countResult, rows, typeCountRows] = await Promise.all([
          tx
            .select({ count: sql<number>`count(*)`.as('count') })
            .from(saasSubscriptions)
            .where(searchCondition)
            .then((r) => r[0]),

          tx
            .select({
              id: saasSubscriptions.id,
              organizationId: saasSubscriptions.organizationId,
              orgName: reportName,
              erasureReview,
              erasureRequestedAt,
              planId: saasSubscriptions.planId,
              status: saasSubscriptions.status,
              providerId: saasSubscriptions.providerId,
              cancelAtPeriodEnd: saasSubscriptions.cancelAtPeriodEnd,
              currentPeriodEnd: saasSubscriptions.currentPeriodEnd,
              createdAt: saasSubscriptions.createdAt,
              updatedAt: saasSubscriptions.updatedAt,
            })
            .from(saasSubscriptions)
            .leftJoin(
              organization,
              eq(saasSubscriptions.organizationId, organization.id)
            )
            .where(searchCondition)
            .orderBy(desc(reportDate), desc(saasSubscriptions.id))
            .limit(pageSize)
            .offset((page - 1) * pageSize),

          tx
            .select({
              status: saasSubscriptions.status,
              count: sql<number>`count(*)`.as('count'),
            })
            .from(saasSubscriptions)
            .where(
              and(
                inArray(saasSubscriptions.status, [
                  'canceled',
                  'past_due',
                  'unpaid',
                ]),
                ...baseConditions
              )
            )
            .groupBy(saasSubscriptions.status),
        ]);

        const typeCounts = { canceled: 0, past_due: 0, unpaid: 0 };
        for (const row of typeCountRows) {
          if (row.status in typeCounts) {
            typeCounts[row.status as keyof typeof typeCounts] = Number(
              row.count
            );
          }
        }

        return {
          ...paginatedResult(
            rows,
            Number(countResult?.count ?? 0),
            page,
            pageSize
          ),
          typeCounts,
        };
      })
    ),

  // ─── Admin: discount codes with usage stats ────────────────────────────────

  listDiscountCodes: billingAdminProcedure
    .meta({ mcp: false })
    .query(({ ctx }) =>
      readBillingReport(ctx, async (tx) => {
        const codes = await tx
          .select()
          .from(saasDiscountCodes)
          .orderBy(desc(saasDiscountCodes.createdAt))
          .limit(200);

        return codes.map((c) => ({
          id: c.id,
          code: c.code,
          isActive: c.isActive,
          scoped: c.planSpecificDiscounts !== null,
          terms: summarizeDiscount(c),
          discountType: c.discountType,
          discountValue: c.discountValue,
          trialDays: c.trialDays,
          maxUses: c.maxUses,
          currentUses: c.currentUses,
          validFrom: c.validFrom,
          validUntil: c.validUntil,
          createdAt: c.createdAt,
        }));
      })
    ),

  // ─── Admin: revenue over time ──────────────────────────────────────────────

  revenueOverTime: billingAdminProcedure
    .meta({ mcp: false })
    .input(
      z
        .object({
          from: reportTime.optional(),
          to: reportTime.optional(),
        })
        .refine(orderedPeriod)
    )
    .query(async ({ ctx, input }) => {
      const browserId = await ctx.db.transaction((tx) =>
        authorizeBillingReview(tx, ctx)
      );
      const history =
        (await getSubscriptionsDeps().getRevenueOverTime?.(
          input.from,
          input.to
        )) ?? [];
      await ctx.db.transaction((tx) =>
        authorizeBillingReview(tx, ctx, browserId)
      );
      return history;
    }),

  // ─── Token balance (customer-facing) ────────────────────────────────────

  getTokenBalance: protectedProcedure
    .meta({ mcp: false })
    .input(
      z
        .object({
          owner: z.string().min(1).max(128),
          organization: z.string().min(1).max(128).nullable(),
        })
        .strict()
        .optional()
    )
    .query(async ({ ctx, input }) => {
      if (
        input &&
        (input.owner !== ctx.session.user.id ||
          input.organization !== (ctx.activeOrganizationId ?? null))
      ) {
        throw new TRPCError({ code: 'FORBIDDEN' });
      }
      const account = await readBillingAccount(ctx);
      await verifyBillingSummary(ctx, account);
      const { orgId } = account;
      const record = await getTokenBalanceRecord(orgId);
      // A navigation hint only. Preserve the legacy read without extra plan queries.
      let presentation: 'billing' | 'tokens' | 'subscribe' = 'billing';
      if (input && account.canManage) {
        const mode = getBillingConfig().mode;
        if (mode === 'tokens') presentation = 'tokens';
        if (mode === 'subscription-tokens') {
          const deps = getSubscriptionsDeps();
          const native = await getEntitlementSubscription(orgId);
          const paid = native && native.planId !== 'free' ? native : null;
          const existing = paid
            ? null
            : await deps.getExistingMembershipState?.(
                { organizationId: orgId, userId: ctx.session.user.id },
                { db: ctx.db }
              );
          const plan = paid?.planId ?? existing?.access?.planId;
          if (plan && (deps.isTokenPackPlanEligible?.(plan) ?? true))
            presentation = 'tokens';
          else if (!plan && !existing?.collectionHeld)
            presentation = 'subscribe';
        }
      }
      await verifyBillingSummary(ctx, account);
      const planBalance = record?.planBalance ?? 0;
      const purchasedBalance = record?.balance ?? 0;
      return {
        orgId,
        ...(input ? { presentation } : {}),
        /** Total spendable (plan + purchased) */
        balance: planBalance + purchasedBalance,
        /** Expiring subscription allowance */
        planBalance,
        /** Permanent tokens (packs, bonuses, refunds) */
        purchasedBalance,
        lifetimeAdded: record?.lifetimeAdded ?? 0,
        lifetimeUsed: record?.lifetimeUsed ?? 0,
      };
    }),

  getMembershipHistory: subscriptionProcedure
    .meta({ mcp: false })
    .input(billingPage)
    .query(({ ctx, input }) => {
      if (ctx.site) throw new TRPCError({ code: 'FORBIDDEN' });
      return membershipHistory(ctx, input);
    }),
  getCheckoutHistory: protectedProcedure
    .meta({ mcp: false })
    .input(billingPage)
    .query(({ ctx, input }) => billingHistory(ctx, input)),

  getTokenTransactions: protectedProcedure
    .meta({ mcp: false })
    .input(walletPage)
    .query(({ ctx, input }) => walletEntries(ctx, input)),

  // ─── Token admin mutations ──────────────────────────────────────────────

  reviewWallet: billingAdminProcedure
    .meta({ mcp: false })
    .input(staffWalletInput)
    .query(({ ctx, input }) => reviewStaffWallet(ctx, input)),
  addTokens: billingAdminProcedure
    .meta({ mcp: false })
    .input(staffCredit)
    .mutation(({ ctx, input }) => adjustWallet(ctx, input)),
  deductTokens: billingAdminProcedure
    .meta({ mcp: false })
    .input(staffDebit)
    .mutation(({ ctx, input }) => adjustWallet(ctx, input)),
});
