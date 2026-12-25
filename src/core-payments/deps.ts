import type { PurchaseAnalyticsDeps } from './types/purchase-analytics';
import { TRPCError } from '@trpc/server';

/**
 * core-payments dependency injection.
 *
 * Framework conventions (trpc, db, user/org/member tables, audit, core utils)
 * are imported directly. Only project-specific behavior is injected here.
 */
import type {
  PaymentProviderConfig,
  WebhookEvent,
} from '@/core-payments/types/payment';
import type { DrizzleDBOrTx } from '@/server/db';

/** Minimal plan shape needed by payment providers for price resolution. */
export interface PaymentPlanInfo {
  currency?: string;
  id: string;
  name: string;
  priceMonthly: number;
  priceQuarterly?: number;
  priceYearly: number;
  trialDays?: number;
  providerPrices: Record<
    string,
    { monthly?: string; quarterly?: string; yearly?: string }
  >;
}

export interface PaymentsDeps {
  /** Project account holds and owner proof. Required for imported identities. */
  authorizeBillingProfile?: (
    tx: DrizzleDBOrTx,
    scope: { organizationId: string; userId: string }
  ) => Promise<void>;
  /** Optional, default-off analytics configuration and current checkout ownership. */
  purchaseAnalytics?: PurchaseAnalyticsDeps;
  /** Get enabled payment provider configs (for UI). */
  getEnabledProviderConfigs: () => PaymentProviderConfig[];

  /** Get a plan by ID (for price resolution in providers). */
  getPlan: (id: string) => PaymentPlanInfo | undefined;

  /** Get a plan by provider price ID (for webhook event processing). */
  getPlanByProviderPriceId: (
    providerId: string,
    priceId: string
  ) => PaymentPlanInfo | undefined;

  /** Get provider price ID for a plan + interval. */
  getProviderPriceId: (
    plan: PaymentPlanInfo,
    providerId: string,
    interval: 'monthly' | 'quarterly' | 'yearly'
  ) => string | null | undefined;

  /** Resolve the active organization ID for a user. */
  resolveOrgId: (activeOrgId: string | null, userId: string) => Promise<string>;

  /** Broadcast a real-time event to a WebSocket channel. Fire-and-forget. */
  broadcastEvent: (
    channel: string,
    type: string,
    payload: Record<string, unknown>
  ) => void;

  /**
   * Look up active subscription for an org (optional — only if subscriptions module installed).
   * Used by Stripe provider to check for existing customer ID.
   */
  getActiveSubscriptionForOrg?: (
    orgId: string
  ) => Promise<{ providerCustomerId: string | null } | null>;

  /**
   * Milliseconds a customer already paid for on a membership that will not renew.
   * A provider that sets its own terms adds them to the first one.
   */
  getPaidTimeElsewhere?: (organizationId: string) => Promise<number>;

  /**
   * Read local state before retrieving mutable Stripe subscription or failure details.
   * Required for those callbacks. A null result means no local row existed yet.
   */
  readSubscriptionRevision?: (
    providerId: string,
    providerSubscriptionId: string
  ) => Promise<string | null>;

  /**
   * Subscription-lifecycle webhook handler (optional — only if the subscriptions
   * module is installed). `dispatchPaymentEvent()` falls back to it for events
   * no one-time registry handler claims; without it a recovered subscription
   * payment cannot be fulfilled and reconciliation reports the failure.
   * Wire as `(p) => import('@/core-subscriptions/lib/webhook-handler').then((m) => m.handleSubscriptionWebhookEvent(p))`.
   */
  handleSubscriptionWebhookEvent?: (params: {
    event: WebhookEvent;
    providerId: string;
  }) => Promise<void>;
}

// Startup and route bundles have distinct module instances in one deployment process.
const runtime = globalThis as typeof globalThis & {
  __indigoPaymentsDeps?: PaymentsDeps;
};

export function setPaymentsDeps(deps: PaymentsDeps): void {
  runtime.__indigoPaymentsDeps = deps;
}

export function getPaymentsDeps(): PaymentsDeps {
  if (!runtime.__indigoPaymentsDeps) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message:
        'Payments dependencies not configured. Call setPaymentsDeps() at startup: see src/core-payments/deps.ts',
    });
  }
  return runtime.__indigoPaymentsDeps;
}
