import type { ComponentType } from 'react';

import type { TokenPackDefinition } from '../types/billing';
import type { SubscriptionCheckoutProps } from './SubscriptionCheckout';

/** What the address of the billing page asks for. */
export type BillingOffer =
  | ({ kind: 'membership' } & NonNullable<
      SubscriptionCheckoutProps['initialSelection']
    >)
  | { kind: 'tokens'; pack: Pick<TokenPackDefinition, 'id'> };

/** The part of the billing state that tells which plan the member has. */
export interface MemberPlan {
  subscription: { planId: string } | null;
  existingMembership: { access: { planId: string } | null } | null;
}

/**
 * What a project may change on the billing page of the member. Fill it in
 * `src/config/billing-slots.tsx`, so the page itself stays the file of the module. Slots only
 * shape the page: the server checks every price, plan and permission itself.
 */
export interface BillingSlots {
  /** Below the heading, also when the billing state cannot be read. */
  Intro?: ComponentType;
  /**
   * Preselects a membership or shows one token pack only. Return 'unavailable' for an offer that
   * is no longer sold, and undefined when the address asks for nothing. Nothing is bought here.
   */
  readOffer?: (
    query: Pick<URLSearchParams, 'getAll'>
  ) => BillingOffer | 'unavailable' | undefined;
  /** Whether this member may buy token packs. Everybody may when it is left out. */
  canBuyPacks?: (plan: MemberPlan) => boolean;
  /**
   * Whether purchase analytics may hold this new checkout for a moment. It may hold every one
   * when this is left out.
   */
  tracksCheckout?: (checkout: { providerId: string; url: string }) => boolean;
  /** After the provider confirmed a payment and the member came back from a checkout. */
  PurchaseConfirmed?: ComponentType<{
    /** From the address. It can name another checkout than the confirmed one. */
    checkoutId: string;
    /** The address names the confirmed checkout. */
    current: boolean;
  }>;
}
