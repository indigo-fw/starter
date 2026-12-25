export const FiniteAccessState = {
  STAGED: 'staged',
  ENABLED: 'enabled',
  REVOKED: 'revoked',
  SUPERSEDED: 'superseded',
} as const;

export const BillingContinuityState = {
  HELD: 'held',
  RELEASED: 'released',
} as const;

export const ExistingCancellationState = {
  NONE: 'none',
  REQUESTED: 'requested',
  PENDING: 'pending',
  CONFIRMED: 'confirmed',
  REVIEW: 'review',
} as const;
interface ExistingAccess {
  id: string;
  planId: string;
  validUntil: string;
  reviewAfter: string | null;
}
/** Read-only access from an agreement another application still bills. It never grants tokens. */
export interface ExternalMembershipAccess extends ExistingAccess {
  kind: 'external';
  interval: 'monthly' | 'quarterly' | 'yearly' | null;
  paidUntil: string;
  /** Next charge by the other application, null when it will not renew. */
  renewsAt: string | null;
  pastDue: boolean;
  trial: boolean;
}
export interface ExistingMembershipState {
  access:
    (ExistingAccess & { kind: 'finite' }) | ExternalMembershipAccess | null;
  /** Blocks a second recurring agreement and the billing portal. */
  collectionHeld: boolean;
  /** The hold comes from an application that still charges the customer. */
  collectedElsewhere?: boolean;
  cancellation: {
    available: boolean;
    state: (typeof ExistingCancellationState)[keyof typeof ExistingCancellationState];
  };
}
