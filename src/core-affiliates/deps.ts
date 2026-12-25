/**
 * core-affiliates dependency injection.
 *
 * Framework conventions (trpc, user table, db, audit) are imported directly.
 * Only project-specific cross-module dependencies are injected here.
 */
import type { ReadPartnerReceipt } from './lib/affiliates';
import type { InviteReader } from './lib/invite-rewards';
import type { SQL } from 'drizzle-orm';

export interface AffiliatesDeps {
  /** Optional per-request gate for new partner enrollment and sharing. */
  partnerProgramEnabled?: () => boolean;
  inviteReview?: InviteReader;
  /** Server-owned aggregate input. Each charge occurs once, with its buyer, state, cents and currency. */
  acquisitionReceipts?: () => SQL | null;
  /** Optional USD receipt verification. No payout or external call. */
  commissionReview?: {
    enabled: () => boolean;
    receipt: (userId: string) => ReadPartnerReceipt;
  };
  /**
   * Legacy aggregate helper. The staff report requires acquisitionReceipts.
   * Returns a map of userId → { totalRevenueCents, hasSucceededPayment }.
   * Without billing, return an empty map.
   */
  getRevenueByUsers: (
    userIds: string[]
  ) => Promise<Map<string, { totalRevenueCents: number }>>;

  /**
   * Deprecated table reference. A transaction row alone cannot prove fulfillment or the buyer.
   * Without billing, pass null. The staff report marks amounts unavailable.
   */
  paymentTransactionsTable: {
    userId: unknown;
    status: unknown;
    amountCents: unknown;
  } | null;
}

// Next instrumentation and tRPC can load distinct copies in one process.
const runtime = globalThis as typeof globalThis & {
  __indigoAffiliatesDeps?: AffiliatesDeps;
};

export function setAffiliatesDeps(deps: AffiliatesDeps): void {
  runtime.__indigoAffiliatesDeps = deps;
}

export function getAffiliatesDeps(): AffiliatesDeps {
  if (!runtime.__indigoAffiliatesDeps) {
    throw new Error(
      'Affiliates dependencies not configured. Call setAffiliatesDeps() at startup — see src/core-affiliates/deps.ts'
    );
  }
  return runtime.__indigoAffiliatesDeps;
}
