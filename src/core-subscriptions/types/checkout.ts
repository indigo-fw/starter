export enum SubscriptionCheckoutStatus {
  CREATING = 'creating',
  PENDING = 'pending',
  FULFILLED = 'fulfilled',
  REVIEW = 'review',
  FAILED = 'failed',
  REFUNDED = 'refunded',
}
export enum BillingCheckoutKind {
  SUBSCRIPTION = 'subscription',
  TOKEN_PACK = 'token_pack',
}
export enum CheckoutPaymentStatus {
  UNKNOWN = 'unknown',
  ACCEPTED = 'accepted',
  FAILED = 'failed',
  REFUNDED = 'refunded',
}
export const erasedCheckoutOwner = 'erased-checkout-owner';
