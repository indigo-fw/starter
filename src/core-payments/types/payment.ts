export type {
  CheckoutInspection,
  CheckoutInspectionRequest,
  CheckoutInspectionState,
  ErasedCheckoutObservation,
} from '../lib/checkout-inspection';
export type BillingInterval = 'monthly' | 'quarterly' | 'yearly';

// ─── Payment Provider Abstraction ────────────────────────────────────────────

export enum TransactionStatus {
  PENDING = 'pending',
  AUTHORIZED = 'authorized',
  CAPTURED = 'captured',
  SUCCESSFUL = 'successful',
  FAILED = 'failed',
  VOIDED = 'voided',
  REFUNDED = 'refunded',
  PARTIALLY_REFUNDED = 'partially_refunded',
}

export type PaymentMethodType =
  'card' | 'bank_transfer' | 'crypto' | 'wallet' | 'bnpl';

export enum DiscountType {
  PERCENTAGE = 'percentage',
  FIXED_PRICE = 'fixed_price',
  TRIAL = 'trial',
  FREE_TRIAL = 'free_trial',
}

// ─── Checkout ────────────────────────────────────────────────────────────────

interface CheckoutParamsBase {
  successUrl: string;
  cancelUrl: string;
  customerEmail?: string;
  metadata?: Record<string, string>;
}

export interface SubscriptionCheckoutParams extends CheckoutParamsBase {
  /** Must match the server-configured plan currency; defaults to USD. */
  currency?: string;
  mode?: 'subscription';
  organizationId: string;
  planId: string;
  interval: 'monthly' | 'quarterly' | 'yearly';
  discountCode?: string;
  discount?: DiscountDefinition;
  originalPriceCents?: number;
  finalPriceCents?: number;
}

export interface OneTimeCheckoutParams extends CheckoutParamsBase {
  mode: 'payment';
  /** Amount in cents */
  finalPriceCents: number;
  /** Currency code (defaults to 'usd') */
  currency?: string;
  /** Line item display name */
  productName?: string;
}

export type CheckoutParams = SubscriptionCheckoutParams | OneTimeCheckoutParams;
export type SubscriptionCheckoutTerms = Pick<
  SubscriptionCheckoutParams,
  'planId' | 'interval' | 'currency' | 'originalPriceCents'
>;
export type PreparedSubscriptionCheckout = (
  params: Omit<
    SubscriptionCheckoutParams,
    keyof SubscriptionCheckoutTerms | 'mode'
  >
) => Promise<CheckoutResult>;

export interface CheckoutResult {
  url: string;
  transactionId?: string;
  providerId: string;
}

// ─── Webhook ─────────────────────────────────────────────────────────────────

export type WebhookEventType =
  | 'subscription.activated'
  | 'subscription.paid'
  | 'subscription.updated'
  | 'subscription.canceled'
  | 'payment.authorized'
  | 'payment.captured'
  | 'payment.completed'
  | 'payment.failed'
  | 'payment.review'
  | 'payment.refunded'
  | 'payment.voided';

/** Verified provider payment evidence, stable across different webhook deliveries. */
export interface SubscriptionPaymentReceipt {
  reference: string;
  amountCents: number;
  currency: string;
  paidAt: Date;
}

export interface VerifiedPaymentAmounts {
  reference: string;
  amountCents: number;
  currency: string;
  taxCents: number;
  shippingCents: number;
}

export interface WebhookEvent {
  /** Internal subscription row observation. Never copy from webhook metadata. */
  subscriptionRevision?: string | null;
  /** Signed charge evidence, used only to fence automatic refund retries. */
  stripeRefund?: Extract<
    import('../lib/stripe-review').ReviewNotice,
    { kind: 'charge.refunded' }
  >;
  /** Evidence only. This event cannot fulfil, reverse or route a purchase. */
  reviewNotice?: import('../lib/stripe-review').ReviewNotice;
  /** Explicitly verified checkout settlement; activation/trial or a redirect alone is not payment evidence. */
  checkoutPaymentStatus?: 'accepted' | 'failed' | 'refunded';
  /** The refunded payment bought a membership term, which ends with the refund. */
  endsPaidTerm?: true;
  /** Processor checkout identity derived from the verified payment or inspection. */
  providerCheckoutReference?: string;
  /** Checkout selection from a verified original-invoice callback. Reconcile the processor checkout before linking. */
  originalCheckoutId?: string;
  /** Optional local target derived by verified provider/reconciliation code; ownership is checked on activation. */
  subscriptionId?: string;
  paymentReceipt?: SubscriptionPaymentReceipt;
  /** Tokens of this paid term when an offer sold it with another amount than the plan has. */
  paidTokens?: number;
  /** Optional accounting evidence for the exact verified payment receipt. */
  paymentAmounts?: VerifiedPaymentAmounts;
  interval?: BillingInterval;
  type: WebhookEventType;
  organizationId?: string;
  planId?: string;
  status?: string;
  providerSubscriptionId?: string;
  providerCustomerId?: string;
  providerPriceId?: string;
  periodStart?: Date;
  periodEnd?: Date;
  cancelAtPeriodEnd?: boolean;
  providerData?: Record<string, unknown>;
}

// ─── Provider ────────────────────────────────────────────────────────────────

export interface PaymentProviderConfig {
  id: string;
  name: string;
  description: string;
  supportsRecurring: boolean;
  /**
   * Provider can process `mode: 'payment'` checkouts AND its webhook route
   * can route one-time purchases (token packs) back to their handlers.
   */
  supportsOneTimePayments?: boolean;
  /** A customer portal is implemented for this provider, not inferred from its ID. */
  supportsCustomerPortal?: boolean;
  /** Explicit opt-in to a browser-only, masked listing for an existing portal customer. */
  supportsStoredPaymentMethods?: boolean;
  enabled: boolean;
  allowedIntervals?: ('monthly' | 'quarterly' | 'yearly')[];
  /** Memberships renew because this application charges the stored card, not the processor. */
  renewedByApp?: true;
  capabilities?: {
    authCapture?: boolean;
    partialCapture?: boolean;
    void?: boolean;
    storedPaymentMethods?: boolean;
    partialRefund?: boolean;
  };
}

export interface PaymentProvider {
  /** Only the isolated, synthetic test merchant. Never inferred from event contents or request headers. */
  readonly syntheticMerchant?: true;
  config: PaymentProviderConfig;
  createCheckout(params: CheckoutParams): Promise<CheckoutResult>;
  /** Read-only price verification. Use the returned dispatcher only after local reservation. */
  prepareSubscriptionCheckout?(
    terms: SubscriptionCheckoutTerms
  ): Promise<PreparedSubscriptionCheckout>;
  handleWebhook(request: Request): Promise<WebhookEvent>;
  /** Authenticated processor read only, never a new charge or a merchant return URL. */
  inspectCheckout?(
    request: import('../lib/checkout-inspection').CheckoutInspectionRequest
  ): Promise<import('../lib/checkout-inspection').CheckoutInspection>;
  /** Read-only accounting evidence. Implementations must not persist processor payloads or dispatch fulfilment. */
  inspectErasedCheckout?(
    request: import('../lib/checkout-inspection').CheckoutInspectionRequest
  ): Promise<import('../lib/checkout-inspection').ErasedCheckoutObservation>;
  createPortalSession?(
    orgId: string,
    returnUrl: string,
    customerId: string
  ): Promise<string>;

  // Auth/capture flow
  authorize?(params: AuthorizeParams): Promise<AuthorizeResult>;
  capture?(params: CaptureParams): Promise<CaptureResult>;
  void?(providerTxId: string): Promise<VoidResult>;

  /** Own card page. The browser exchanges the card for one-time tokens at the processor. */
  cardPage?: CardPageProvider;
  /** Renewal charges started by this application, see core-subscriptions/lib/app-renewals.ts. */
  renewals?: RenewalProvider;

  // Refund (richer return type)
  refund?(providerTxId: string, amountCents?: number): Promise<RefundResult>;

  // Stored payment methods
  listPaymentMethods?(
    orgId: string,
    customerId: string
  ): Promise<import('../lib/masked-cards').MaskedCards>;
  createSetupIntent?(customerId: string): Promise<SetupIntentResult>;
  deletePaymentMethod?(paymentMethodId: string): Promise<boolean>;
}

export interface CardPageProvider {
  view(
    paymentId: string,
    userId: string
  ): Promise<import('../lib/inovio/card-payment').CardPaymentView>;
  prepare(
    paymentId: string,
    userId: string,
    savedCardId?: string
  ): Promise<
    Awaited<ReturnType<typeof import('../lib/inovio/card-payment').prepareCard>>
  >;
  pay(
    paymentId: string,
    buyer: { userId: string; email: string },
    card: import('../lib/inovio/card-payment').CardInput
  ): Promise<import('../lib/inovio/card-payment').PayResult>;
  payWithSaved(
    paymentId: string,
    buyer: { userId: string; email: string },
    card: import('../lib/inovio/card-payment').SavedCardInput
  ): Promise<import('../lib/inovio/card-payment').PayResult>;
  /** The buyer leaves before anything was charged. False when it is too late for that. */
  cancel(paymentId: string, userId: string): Promise<boolean>;
  savedCards(
    owner: CardOwner,
    membership?: string | null
  ): Promise<import('../lib/inovio/saved-cards').SavedCard[]>;
  setDefaultCard(owner: CardOwner, id: string): Promise<void>;
  removeCard(owner: CardOwner, id: string): Promise<void>;
}
export interface CardOwner {
  organizationId: string;
  userId: string;
}

/** `open` has no known outcome yet and must never be charged again. */
export type RenewalChargeStatus = 'open' | 'paid' | 'declined';
export interface RenewalCharge {
  id: string;
  status: RenewalChargeStatus;
  soft: boolean;
  /** The charge never reached the bank. */
  outage: boolean;
  createdAt: Date;
  changedAt: Date;
  retry: { failures: number; at: Date | null; revokesAccess: boolean } | null;
}
export interface RenewalProvider {
  /** Charges of one term, oldest first. */
  list(
    tx: import('@/server/db').DrizzleDBOrTx,
    subscriptionId: string,
    termEnd: Date
  ): Promise<RenewalCharge[]>;
  /** False when the membership was paid in the other payment mode. It is then left alone. */
  chargeable(
    client: import('@/server/db').DbClient,
    organizationId: string,
    providerSubscriptionId: string
  ): Promise<boolean>;
  /** Whether the next renewal has a card to charge. */
  hasCard(
    client: import('@/server/db').DbClient,
    organizationId: string,
    providerSubscriptionId: string
  ): Promise<boolean>;
  /** Successful renewals of the account since the given time. */
  countPaid(
    tx: import('@/server/db').DrizzleDBOrTx,
    organizationId: string,
    since: Date
  ): Promise<number>;
  /** Reserve a charge inside the caller's transaction. Null when no card is stored. */
  reserve(
    tx: import('@/server/db').DrizzleDBOrTx,
    order: {
      organizationId: string;
      userId: string;
      subscriptionId: string;
      providerSubscriptionId: string;
      termEnd: Date;
      number: number;
      planId: string;
      interval: BillingInterval;
      amountCents: number;
      currency: string;
      description: string;
    }
  ): Promise<string | null>;
  /** Charge a reserved renewal once and deliver a payment. Safe to repeat. */
  charge(chargeId: string): Promise<RenewalChargeStatus>;
  /** Without charging: ask the processor about an open charge, or deliver a paid one again. */
  resolve(chargeId: string): Promise<RenewalChargeStatus>;
  saveRetry(
    tx: import('@/server/db').DrizzleDBOrTx,
    chargeId: string,
    retry: { failures: number; at: Date | null; revokesAccess: boolean }
  ): Promise<void>;
  /** The price an offer promised for every renewal, if there was one. */
  lockedPrice(
    tx: import('@/server/db').DrizzleDBOrTx,
    providerSubscriptionId: string,
    interval: BillingInterval
  ): Promise<number | null>;
}

// ─── Authorization / Capture ────────────────────────────────────────────────

export interface AuthorizeParams {
  amountCents: number;
  currency: string;
  customerId: string;
  paymentMethodId?: string;
  metadata?: Record<string, string>;
  /** Server-initiated payment (no user present) */
  offSession?: boolean;
}

export interface AuthorizeResult {
  providerTxId: string;
  status: 'authorized' | 'requires_action' | 'failed';
  amountCents: number;
  /** Client secret for 3DS confirmation (Stripe) */
  clientSecret?: string;
}

export interface CaptureParams {
  providerTxId: string;
  /** Omit to capture full authorized amount */
  amountCents?: number;
}

export interface CaptureResult {
  providerTxId: string;
  status: 'captured' | 'failed';
  capturedAmountCents: number;
}

export interface VoidResult {
  providerTxId: string;
  status: 'voided' | 'failed';
}

// ─── Refund ─────────────────────────────────────────────────────────────────

export interface RefundResult {
  refundId: string;
  providerTxId: string;
  status: 'pending' | 'succeeded' | 'failed';
  amountCents: number;
}

// ─── Stored Payment Methods ─────────────────────────────────────────────────

/** Legacy adapter record. Never expose a processor identifier to the saved-card UI. */
export interface StoredPaymentMethod {
  id: string;
  type: PaymentMethodType;
  last4?: string;
  brand?: string;
  expiryMonth?: number;
  expiryYear?: number;
  isDefault: boolean;
}

export interface SetupIntentResult {
  clientSecret: string;
  setupIntentId: string;
}

// ─── Discount ────────────────────────────────────────────────────────────────

export interface DiscountDefinition {
  type: DiscountType;
  /** Percentage (0-100) or fixed price in cents */
  value?: number;
  trialDays?: number;
  trialPriceCents?: number;
  /** Tokens of the trial term, when they differ from the plan. */
  trialTokens?: number;
  /** What a paid trial renews for. The plan price when absent. */
  renewalPriceCents?: number;
}

export interface DiscountValidationResult {
  valid: boolean;
  discountId?: string;
  message?: string;
  discount?: DiscountDefinition;
  finalPriceCents?: number;
}
