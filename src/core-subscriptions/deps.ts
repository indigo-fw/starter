import { TRPCError } from '@trpc/server';

/**
 * core-subscriptions dependency injection.
 *
 * Framework conventions (trpc, db, user/org/member tables, audit, core utils)
 * are imported directly. Only project-specific behavior is injected here.
 */
import type {
  PaymentProvider,
  PaymentProviderConfig,
} from '@/core-payments/types/payment';
import type {
  CheckoutAnalyticsOrigin,
  CheckoutAnalyticsOriginInput,
  PurchaseAnalyticsRequest,
} from '@/core-payments/types/purchase-analytics';
import type { ExistingBillerAdapter } from '@/core-subscriptions/lib/existing-billing-contract';
import type { TokenDbClient } from '@/core-subscriptions/lib/token-service';
import type { PlanDefinition } from '@/core-subscriptions/types/billing';
import type { ExistingMembershipState } from '@/core-subscriptions/types/finite-access';
import { setOwnerNoticeCheck } from '@/core/lib/email/deps';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';

export interface SubscriptionsDeps {
  /** Reserved project codes can only be managed by the owning workflow. */
  managedDiscount?: (offer: { id?: string; code: string }) => boolean;
  /** Project eligibility checked inside the discount reservation before any usage changes. */
  authorizeDiscountUse?: (
    tx: DrizzleDBOrTx,
    request: {
      id: string;
      code: string;
      userId: string;
      planId: string;
      interval?: 'monthly' | 'quarterly' | 'yearly';
      checkout: boolean;
      expectedDiscountId?: string;
      expectedDiscountPriceCents?: number;
    }
  ) => Promise<boolean>;
  /** Optional project ownership and reconciliation checks in the read transaction. */
  authorizeWalletHistory?: (
    tx: DrizzleDBOrTx,
    scope: { organizationId: string; userId: string }
  ) => Promise<void>;
  /** Optional server-only origin resolution before external checkout. */
  getCheckoutAnalyticsOrigin?: (
    request: PurchaseAnalyticsRequest
  ) => Promise<CheckoutAnalyticsOrigin | undefined>;
  /** Same transaction as reservation; a configured origin must never be silently discarded. */
  recordCheckoutAnalyticsOrigin?: (
    tx: DrizzleDBOrTx,
    origin: CheckoutAnalyticsOriginInput
  ) => Promise<void>;
  /** Explicit server-side existing-biller integration. Cancellation remains available when new purchases are disabled. */
  existingBiller?: ExistingBillerAdapter;
  /** Optional display policy. Project guards separately authorize starting and resuming a pack. */
  isTokenPackPlanEligible?: (planId: string | undefined) => boolean;
  /** Project-owned existing-membership advisory. Errors must propagate; this never substitutes for mutation guards. */
  getExistingMembershipState?: (
    scope: { organizationId: string; userId: string },
    options: { db: DrizzleDB }
  ) => Promise<ExistingMembershipState>;
  /**
   * Another application that still renews the memberships this one took over. Returns
   * the reason to stop all renewals, so that nobody is charged by both.
   */
  findOtherBiller?: () => Promise<string | null>;
  /** Read imported subscription-credit evidence inside the caller's transaction.
   * Missing/unavailable evidence must throw; null means verified no prior credit.
   */
  getHistoricalSubscriptionGrantAt?: (
    orgId: string,
    tx: TokenDbClient
  ) => Promise<Date | null>;

  /** All plan definitions for this project. */
  getPlans: () => PlanDefinition[];

  /** Get a plan by ID. */
  getPlan: (id: string) => PlanDefinition | undefined;

  /** Get a plan by provider price ID. */
  getPlanByProviderPriceId: (
    providerId: string,
    priceId: string
  ) => PlanDefinition | undefined;

  /** Get provider price ID for a plan + interval. */
  getProviderPriceId: (
    plan: PlanDefinition,
    providerId: string,
    interval: 'monthly' | 'quarterly' | 'yearly'
  ) => string | null | undefined;

  /** Resolve the active organization ID for a user. */
  resolveOrgId: (activeOrgId: string | null, userId: string) => Promise<string>;

  /** Send a notification to all org members. Fire-and-forget. */
  sendOrgNotification: (
    orgId: string,
    params: {
      title: string;
      body: string;
      type?: string;
      category?: string;
      actionUrl?: string;
    }
  ) => void;

  /** Enqueue a template email. Fire-and-forget. Returns a promise (can be caught). */
  enqueueTemplateEmail: (
    to: string,
    template: string,
    data: Record<string, unknown>,
    owner?: {
      accountId: string;
      ownerOrganizationId: string;
      ownerRevision: string;
      locale: import('@/lib/constants').Locale;
    }
  ) => Promise<void>;

  /** Broadcast a real-time event to a WebSocket channel. Fire-and-forget. */
  broadcastEvent: (
    channel: string,
    type: string,
    payload: Record<string, unknown>
  ) => void;

  // ─── Cross-module: payment capabilities (provided via project wiring) ─────

  /** Get total revenue for a given transaction status. Provided by core-payments. */
  getTransactionRevenue?: (
    status: string,
    from?: string,
    to?: string
  ) => Promise<Array<{ currency: string; cents: number }>>;

  /** Get recent transactions with org names (for billing admin). Provided by core-payments. */
  getRecentTransactions?: (
    limit: number,
    from?: string,
    to?: string
  ) => Promise<
    Array<{
      id: string;
      organizationId: string;
      orgName: string | null;
      providerId: string;
      amountCents: number;
      currency: string;
      status: string;
      planId: string | null;
      interval: string | null;
      createdAt: Date;
      test?: boolean;
    }>
  >;

  /** Get revenue over time (for billing charts). Provided by core-payments. */
  getRevenueOverTime?: (
    from?: string,
    to?: string
  ) => Promise<
    Array<{
      date: string;
      currency: string;
      revenue: number;
      count: number;
    }>
  >;

  /** Get a payment provider instance by ID. Provided by core-payments. */
  getProvider?: (id: string) => Promise<PaymentProvider | null>;

  /** Check if any billing provider is enabled. Provided by core-payments. */
  isBillingEnabled?: () => boolean;

  /** Get enabled provider configs (for UI). Provided by core-payments. */
  getEnabledProviders?: () => PaymentProviderConfig[];

  /** Replay processor-verified events through registered normal financial fulfilment. */
  dispatchPaymentEvent?: (params: {
    event: import('@/core-payments/types/payment').WebhookEvent;
    providerId: string;
    eventId: string;
  }) => Promise<unknown>;

  /** Reconcile stale pending transactions. Provided by core-payments. */
  runReconciliation?: () => Promise<void>;
}

// Startup and route bundles have distinct module instances in one deployment process.
const runtime = globalThis as typeof globalThis & {
  __indigoSubscriptionsDeps?: SubscriptionsDeps;
};

export function setSubscriptionsDeps(deps: SubscriptionsDeps): void {
  runtime.__indigoSubscriptionsDeps = deps;
  setOwnerNoticeCheck(async (...args) =>
    (await import('./lib/billing-email')).billingNoticeCurrent(...args)
  );
}

export function getSubscriptionsDeps(): SubscriptionsDeps {
  if (!runtime.__indigoSubscriptionsDeps) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message:
        'Subscriptions dependencies not configured. Call setSubscriptionsDeps() at startup: see src/core-subscriptions/deps.ts',
    });
  }
  return runtime.__indigoSubscriptionsDeps;
}
