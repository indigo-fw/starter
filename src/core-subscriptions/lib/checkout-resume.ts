import { getSubscriptionsDeps } from '../deps';
import { saasSubscriptionCheckouts as checkouts } from '../schema/subscriptions';
import {
  CheckoutPaymentStatus,
  BillingCheckoutKind as Kind,
  SubscriptionCheckoutStatus,
} from '../types/checkout';
import { assertCheckoutAllowed } from './account-policy';
import { configuredProvider, hostedDestination } from './checkout-provider';
import { denied, verifyCheckoutSession } from './checkout-session';
import {
  type BillingAccountContext,
  requireBillingAdmin,
} from './customer-billing-state';
import { portalCustomer } from './portal-customer';
import { resumableCheckout } from './subscription-checkout';
import { and, eq, sql } from 'drizzle-orm';

import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import { requireRecentSession } from '@/core/lib/auth/session-policy';

type CheckoutContext = BillingAccountContext & {
  headers: Headers;
  session: { user: { id: string }; session?: { id: string } | null };
};

export function requireCheckoutBrowser(ctx: CheckoutContext) {
  const sid = ctx.session.session?.id;
  if (
    !sid ||
    isImpersonation(ctx.session.session) ||
    !ctx.headers ||
    ctx.headers.has('authorization') ||
    ctx.headers.has('x-api-key')
  )
    denied();
  return sid;
}

export async function checkPortal(
  ctx: CheckoutContext,
  org: string,
  providerId: string,
  expected?: string
) {
  const sid = requireCheckoutBrowser(ctx);
  if ((await requireBillingAdmin(ctx)) !== org) denied();
  const userId = ctx.session.user.id;
  return withUserWrite(ctx.db, userId, async (tx) => {
    await assertCheckoutAllowed(org, 'portal', { kind: Kind.SUBSCRIPTION, tx });
    await verifyCheckoutSession(tx, org, userId, sid);
    await getSubscriptionsDeps().authorizeWalletHistory?.(tx, {
      organizationId: org,
      userId,
    });
    const customer = await portalCustomer(tx, org, providerId);
    if (expected !== undefined && customer !== expected) denied();
    configuredProvider(providerId, 'portal');
    // A hosted portal can change saved payment methods. Recheck after the merchant round trip too.
    await requireRecentSession(userId, sid, tx);
    return customer;
  });
}

export async function releasePortal(
  ctx: CheckoutContext,
  org: string,
  providerId: string,
  url: string,
  customer: string
) {
  if (!hostedDestination(url)) denied();
  await checkPortal(ctx, org, providerId, customer);
  return { url };
}

/** Reopen the original merchant session only. Never dispatch a second checkout or a provider request. */
export async function resumeCheckout(ctx: CheckoutContext, checkoutId: string) {
  const sid = requireCheckoutBrowser(ctx);
  const userId = ctx.session.user.id,
    org = await requireBillingAdmin(ctx);
  const current = await getSubscriptionsDeps().getExistingMembershipState?.(
    { organizationId: org, userId },
    { db: ctx.db }
  );

  return withUserWrite(ctx.db, userId, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'subscription-checkout:' + org},0))`
    );
    const predicate = and(
      eq(checkouts.id, checkoutId),
      eq(checkouts.userId, userId),
      eq(checkouts.organizationId, org)
    );
    const [scope] = await tx
      .select({ kind: checkouts.kind })
      .from(checkouts)
      .where(predicate)
      .limit(1);
    const kind = scope?.kind;
    if (kind !== Kind.SUBSCRIPTION && kind !== Kind.TOKEN_PACK) denied();
    if (kind === Kind.SUBSCRIPTION && current?.collectionHeld) denied();
    await assertCheckoutAllowed(org, 'checkout', { kind, userId, tx });
    await verifyCheckoutSession(tx, org, userId, sid);
    const [row] = await tx
      .select()
      .from(checkouts)
      .where(predicate)
      .limit(1)
      .for('share');
    if (
      !row ||
      row.kind !== kind ||
      !resumableCheckout(row, userId) ||
      !row.checkoutUrl
    )
      denied();
    return { url: row.checkoutUrl };
  });
}

/**
 * A customer who goes back from the card page and picks another offer must not wait for the
 * first one to expire. Only a page of our own can be closed, and only before a charge. The
 * few seconds keep a double click from closing the page it has just opened.
 */
export async function unpaidCardPage(ctx: CheckoutContext, org: string) {
  const [row] = await ctx.db
    .select({
      id: checkouts.id,
      reference: checkouts.providerReference,
      providerId: checkouts.providerId,
    })
    .from(checkouts)
    .where(
      and(
        eq(checkouts.organizationId, org),
        eq(checkouts.userId, ctx.session.user.id),
        eq(checkouts.status, SubscriptionCheckoutStatus.PENDING),
        eq(checkouts.paymentStatus, CheckoutPaymentStatus.UNKNOWN),
        sql`${checkouts.createdAt} < (now() - interval '3 seconds')::timestamp`
      )
    )
    .limit(1);
  const { id, reference, providerId } = row ?? {};
  if (!id || !reference || !providerId) return;
  const page = (await getSubscriptionsDeps().getProvider?.(providerId))
    ?.cardPage;
  return (
    page && { id, close: () => page.cancel(reference, ctx.session.user.id) }
  );
}

/** Only right before the new checkout is created. A refused offer must leave the old page open. */
export async function closeUnpaidCardPage(ctx: CheckoutContext, org: string) {
  await (await unpaidCardPage(ctx, org))?.close();
}

export async function releaseCheckout(
  ctx: CheckoutContext,
  result: { url: string; checkoutId: string }
) {
  if (result.url === '/account/billing') return result.url;
  return (await resumeCheckout(ctx, result.checkoutId)).url;
}
