import { BillingCheckoutKind } from '../types/checkout';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';

import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import { getBillingConfig } from '@/core-subscriptions/lib/billing-config';
import { membershipReplaceable } from '@/core-subscriptions/lib/replaceable-membership';
import { getEntitlementSubscription } from '@/core-subscriptions/lib/subscription-access';
import { readSubscriptionCheckout } from '@/core-subscriptions/lib/subscription-checkout';
import { getSubscription } from '@/core-subscriptions/lib/subscription-service';
import {
  ExistingCancellationState,
  type ExistingMembershipState,
} from '@/core-subscriptions/types/finite-access';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import type { db } from '@/server/db';
import { member } from '@/server/db/schema/organization';

export interface BillingAccountContext {
  db: typeof db;
  activeOrganizationId: string | null;
  session: { user: { id: string }; session?: { id: string } | null };
}

export async function readBillingAccount(ctx: BillingAccountContext) {
  const orgId = await getSubscriptionsDeps().resolveOrgId(
    ctx.activeOrganizationId,
    ctx.session.user.id
  );
  const [membership, duplicate] = await ctx.db
    .select({ role: member.role })
    .from(member)
    .where(
      and(
        eq(member.organizationId, orgId),
        eq(member.userId, ctx.session.user.id)
      )
    )
    .limit(2);
  if (!membership || duplicate)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Billing account membership is required',
    });
  return { orgId, canManage: ['owner', 'admin'].includes(membership.role) };
}

export async function requireBillingAdmin(
  ctx: BillingAccountContext
): Promise<string> {
  const account = await readBillingAccount(ctx);
  if (!account.canManage)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Only org owners/admins can manage billing',
    });
  return account.orgId;
}

/** Advisory UI state, never a replacement for each mutation's current ownership and financial-policy checks. */
export async function readCustomerBillingState(ctx: BillingAccountContext) {
  const account = await readBillingAccount(ctx),
    deps = getSubscriptionsDeps();
  const [entitlement, history, checkout, existing] = await Promise.all([
    getEntitlementSubscription(account.orgId),
    getSubscription(account.orgId),
    readSubscriptionCheckout(account.orgId, ctx.session.user.id),
    deps.getExistingMembershipState?.(
      { organizationId: account.orgId, userId: ctx.session.user.id },
      { db: ctx.db }
    ) ??
      Promise.resolve<ExistingMembershipState>({
        access: null,
        collectionHeld: false,
        cancellation: {
          available: false,
          state: ExistingCancellationState.NONE,
        },
      }),
  ]);
  const current = entitlement?.planId === 'free' ? null : entitlement;
  const replaceable = current
    ? await ctx.db.transaction((tx) => membershipReplaceable(tx, current))
    : false;
  const mode = getBillingConfig().mode;
  const packEligible =
    !deps.isTokenPackPlanEligible ||
    deps.isTokenPackPlanEligible(current?.planId ?? existing.access?.planId) ===
      true;
  const methods = deps.isBillingEnabled?.()
    ? (deps.getEnabledProviders?.() ?? []).filter(
        (provider) => provider.enabled
      )
    : [];
  const portal =
    history?.providerCustomerId &&
    methods.find(
      (provider) =>
        provider.id === history.providerId && provider.supportsCustomerPortal
    );
  const managedPortal =
    account.canManage && !existing.collectionHeld && mode !== 'tokens' && portal
      ? portal
      : null;
  return {
    checkout: checkout
      ? {
          ...checkout,
          checkoutUrl: null,
          canResume:
            account.canManage &&
            (checkout.kind === BillingCheckoutKind.TOKEN_PACK
              ? packEligible
              : !existing.collectionHeld) &&
            checkout.canResume === true,
        }
      : null,
    accountId: account.orgId,
    canManage: account.canManage,
    cancellationBrowserId:
      account.canManage &&
      existing.collectionHeld &&
      existing.cancellation.available &&
      !isImpersonation(ctx.session.session)
        ? (ctx.session.session?.id ?? null)
        : null,
    existingMembership: existing,
    canSubscribe:
      account.canManage &&
      mode !== 'tokens' &&
      (!current || replaceable) &&
      !checkout?.waiting &&
      !existing.collectionHeld &&
      methods.length > 0,
    subscription: current
      ? {
          id: current.id,
          planId: current.planId,
          status: current.status,
          currentPeriodEnd: current.currentPeriodEnd,
          /** It cannot renew as it is, so a new purchase may replace it. */
          replaceable,
        }
      : null,
    hasSubscriptionHistory: history !== null,
    portalProviderId: managedPortal?.id ?? null,
    savedCardsProviderId: managedPortal?.supportsStoredPaymentMethods
      ? managedPortal.id
      : null,
    tokenPackProviderIds:
      account.canManage && mode !== 'subscription' && packEligible
        ? methods
            .filter((provider) => provider.supportsOneTimePayments)
            .map((provider) => provider.id)
        : [],
  };
}
