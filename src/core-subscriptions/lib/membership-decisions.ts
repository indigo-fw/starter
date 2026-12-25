import {
  saasSubscriptionCheckouts as checks,
  saasSubscriptionPaymentGrants as grants,
  saasSubscriptions as subs,
  saasDiscountUsages as usages,
} from '../schema/subscriptions';
import {
  type PlanDefinition,
  SubscriptionStatus as State,
} from '../types/billing';
import {
  BillingCheckoutKind as Kind,
  CheckoutPaymentStatus as Payment,
  SubscriptionCheckoutStatus as Status,
} from '../types/checkout';
import { assertCheckoutAllowed } from './account-policy';
import { renewedByApp } from './app-renewed';
import { getBillingConfig } from './billing-config';
import { subscriptionCheckoutReceiptDigest } from './checkout-payment-link';
import { subscriptionCheckoutPaymentLinks as links } from './checkout-payment-link-record';
import { verifyCheckoutSession } from './checkout-session';
import { hasBillingContinuityHold } from './finite-access';
import {
  type RetryRecord,
  normalLapseMs,
  planLocalRetry,
  renewalFailure,
  retryWindow,
} from './local-renewal-attempts';
import { membershipTime } from './membership-clock';
import {
  assertPaidTerm,
  openingPrice,
  openingRetry,
  readOpeningTerm,
} from './opening-terms';
import { assertPaymentGrantLedger } from './payment-grant-evidence';
import {
  billingIntervalMonths,
  getPlanIntervalPrice,
  isBillingInterval,
} from './plan-interval';
import { addMonthsClamped } from './token-grants';
import { addTokens, broadcastTokenBalance } from './token-service';
import { TRPCError } from '@trpc/server';
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';

import type { RenewalProvider } from '@/core-payments/types/payment';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import {
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { paymentCurrency } from '@/core/lib/payment-currency';
import type { DbClient, DrizzleDB, DrizzleDBOrTx as Tx } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';

const intervals = ['monthly', 'quarterly', 'yearly'] as const;
const cancellationFeedback = z
  .object({
    reason: z
      .enum([
        'too_expensive',
        'not_using',
        'not_personal',
        'technical_issues',
        'found_another',
        'other',
      ])
      .optional(),
    note: z
      .string()
      .max(2000)
      .trim()
      .min(1)
      .refine((value) => !value.includes('\0') && !/\p{Cs}/u.test(value))
      .optional(),
  })
  .strict()
  .refine((value) => !!value.reason || !!value.note);
export const decisionSchema = z
  .object({
    id: z.string().uuid(),
    quote: z.string().regex(/^[0-9a-f]{64}$/),
    action: z.enum(['cancel', 'resume', 'change', 'bonus', 'discount']),
    interval: z.enum(intervals).optional(),
    feedback: cancellationFeedback.optional(),
  })
  .strict()
  .refine((v) => !v.feedback || v.action === 'cancel')
  .refine((v) => (v.action === 'change') === (v.interval !== undefined));
type Decision = z.infer<typeof decisionSchema>;
type Owner = { userId: string; organizationId: string };
type DecisionOwner = Owner & { browserId?: string };

async function checkDecisionBrowser(tx: Tx, scope: DecisionOwner) {
  if (scope.browserId !== undefined)
    await verifyCheckoutSession(
      tx,
      scope.organizationId,
      scope.userId,
      scope.browserId
    );
}
type Policy = {
  enabled: () => boolean;
  plan: (id: string) => PlanDefinition | undefined;
  bonus: number;
  discountPercent: number;
  /** An offer the account already took somewhere this module has no record of. */
  offerUsed?: (tx: Tx, userId: string) => Promise<boolean>;
};
const key = Symbol.for('indigo.subscription.decisions');
const runtime = globalThis as typeof globalThis & { [key]?: Readonly<Policy> };
export function installLocalMembershipDecisions(value: Policy) {
  const saved = Object.freeze({
    ...value,
    bonus: z.number().int().min(1).max(1000000).parse(value.bonus),
    discountPercent: z
      .number()
      .int()
      .min(1)
      .max(99)
      .parse(value.discountPercent),
  });
  runtime[key] = saved;
  return () => {
    if (runtime[key] === saved) delete runtime[key];
  };
}
function policy() {
  const current = runtime[key];
  return current?.enabled() && getBillingConfig().mode !== 'tokens'
    ? current
    : null;
}
export function localDecisionsEnabled() {
  return !!policy();
}
function hold(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Membership change needs review',
  });
}
function conflict(): never {
  throw new TRPCError({
    code: 'CONFLICT',
    message: 'Membership changed. Review the current terms.',
  });
}
const provider = 'local-test';
/** Agreements this module may change: no processor holds a renewal of its own for them. */
const managed = (providerId: string) =>
  providerId === provider || renewedByApp(providerId);
/** The simulated renewals below exist for tests. Real ones are in app-renewals.ts. */
function assertHarness() {
  if (process.env.NODE_ENV === 'production') hold();
}
const digest = (v: unknown) =>
  createHash('sha256').update(JSON.stringify(v)).digest('hex');
async function lockOwner(tx: Tx, { userId, organizationId }: Owner) {
  const [account] = await tx
    .select({
      anonymous: user.isAnonymous,
      banned: user.banned,
    })
    .from(user)
    .where(and(eq(user.id, userId), userWritableCondition(sql`${user.id}`)))
    .limit(1)
    .for('update');
  if (!account || account.banned || account.anonymous !== false) hold();
  const [org] = await tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1)
    .for('update');
  if (!org) hold();
  const members = await tx
    .select()
    .from(member)
    .where(
      or(eq(member.organizationId, organizationId), eq(member.userId, userId))
    )
    .limit(2)
    .for('share');
  const m = members[0];
  if (
    members.length !== 1 ||
    !m ||
    m.organizationId !== organizationId ||
    m.userId !== userId ||
    m.role !== 'owner'
  )
    throw new TRPCError({ code: 'FORBIDDEN' });
}
export async function checkoutOwner(
  tx: Tx,
  scope: Owner,
  subscriptionId: string
) {
  const rows = await tx
    .select({
      checkout: checks,
      grant: grants,
      actual: subscriptionCheckoutReceiptDigest(),
      expected: links.receiptSha256,
      providerId: links.providerId,
      reference: links.providerCheckoutReference,
    })
    .from(links)
    .innerJoin(checks, eq(checks.id, links.checkoutId))
    .innerJoin(grants, eq(grants.id, links.paymentGrantId))
    .where(
      and(
        eq(links.subscriptionId, subscriptionId),
        eq(links.organizationId, scope.organizationId)
      )
    )
    .limit(2)
    .for('share');
  const row = rows[0];
  if (rows.length !== 1 || !row) hold();
  const { checkout, grant } = row;
  // A checkout stores a price only when an offer changed it. The receipt always has one.
  const priced = checkout.amountCents !== null || checkout.currency !== null;
  if (
    checkout.kind !== Kind.SUBSCRIPTION ||
    checkout.userId !== scope.userId ||
    checkout.organizationId !== scope.organizationId ||
    !managed(row.providerId) ||
    checkout.providerId !== row.providerId ||
    checkout.subscriptionId !== subscriptionId ||
    checkout.status !== Status.FULFILLED ||
    checkout.paymentStatus !== Payment.ACCEPTED ||
    checkout.providerReference !== row.reference ||
    row.actual !== row.expected ||
    grant.subscriptionId !== subscriptionId ||
    grant.organizationId !== scope.organizationId ||
    grant.providerId !== row.providerId ||
    grant.amountCents <= 0 ||
    grant.planId !== checkout.planId ||
    grant.interval !== checkout.interval ||
    (priced &&
      (grant.currency !== checkout.currency ||
        grant.amountCents !== checkout.amountCents))
  )
    hold();
  await assertPaymentGrantLedger(tx, grant);
  return grant;
}
type RecordRow = {
  id: string;
  action: string;
  quote: string;
  sequence_no: number;
  next_interval: string;
  next_amount: number;
  discounted: boolean;
  currency: string;
  current_term: boolean;
};
async function lockAttempt(tx: Tx, reference: string) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${'indigo.local.renewal.' + reference},0))`
  );
}
async function lastFailure(tx: Tx, decisionId: string) {
  const [attempt] =
    await tx.execute<RetryRecord>(sql`SELECT id, failures, retry_at::text AS retry_at FROM public.saas_local_renewal_attempts
   WHERE decision_id=${decisionId} ORDER BY recorded_at DESC LIMIT 1 FOR SHARE`);
  return attempt;
}
/** The last declined charge of this term, in the shape of a simulated failure. */
async function lastDecline(
  tx: Tx,
  renewals: RenewalProvider | undefined,
  subscriptionId: string,
  end: Date
): Promise<RetryRecord | undefined> {
  const last = (await renewals?.list(tx, subscriptionId, end))?.at(-1);
  return last?.status === 'declined'
    ? {
        id: last.id,
        failures: last.retry?.failures ?? 0,
        retry_at: last.retry?.at?.toISOString() ?? null,
      }
    : undefined;
}
async function terms(tx: Tx, scope: DecisionOwner, configured: Policy) {
  const { organizationId, userId } = scope;
  const rows = await tx
    .select()
    .from(subs)
    .where(
      and(
        eq(subs.organizationId, organizationId),
        inArray(subs.status, [
          State.ACTIVE,
          State.TRIALING,
          State.PAST_DUE,
          State.UNPAID,
          State.PAUSED,
          State.INCOMPLETE,
        ])
      )
    )
    .limit(2)
    .for('update');
  const sub = rows[0];
  if (
    rows.length !== 1 ||
    !sub ||
    !managed(sub.providerId) ||
    !sub.providerSubscriptionId ||
    !isBillingInterval(sub.interval) ||
    !sub.currentPeriodStart ||
    !sub.currentPeriodEnd ||
    ![State.ACTIVE, State.PAST_DUE, State.UNPAID].some(
      (status) => status === sub.status
    )
  )
    return null;
  const now = await membershipTime(tx);
  if (
    !Number.isFinite(now.getTime()) ||
    sub.currentPeriodStart > now ||
    sub.currentPeriodEnd <= sub.currentPeriodStart
  )
    hold();
  // A membership taken over from another biller has no checkout here.
  const opening = await readOpeningTerm(tx, sub.id);
  const first = opening ?? (await checkoutOwner(tx, scope, sub.id));
  const receipt = await assertPaidTerm(tx, sub, now);
  if (
    receipt.amountCents <= 0 ||
    receipt.currency !== first.currency ||
    receipt.periodStart < first.periodStart
  )
    hold();
  const end = sub.currentPeriodEnd.toISOString();
  const [last] = await tx.execute<RecordRow>(
    sql`SELECT id,action,sequence_no,next_interval,next_amount,currency,discounted,quote,period_end=${end}::timestamp AS current_term FROM public.saas_membership_decisions WHERE subscription_id=${sub.id} AND organization_id=${organizationId} AND user_id=${userId} ORDER BY sequence_no DESC LIMIT 1 FOR UPDATE`
  );
  const prior = last?.current_term ? last : null;
  const renewals = renewedByApp(sub.providerId)
    ? (await getSubscriptionsDeps().getProvider?.(sub.providerId))?.renewals
    : undefined;
  const retry = renewedByApp(sub.providerId)
    ? ((await lastDecline(tx, renewals, sub.id, sub.currentPeriodEnd)) ??
      openingRetry(opening, sub))
    : prior
      ? await lastFailure(tx, prior.id)
      : undefined;
  const locked =
    openingPrice(opening, sub, sub.interval) ??
    (renewals
      ? await renewals.lockedPrice(tx, sub.providerSubscriptionId, sub.interval)
      : null);
  const plan = configured.plan(sub.planId);
  const [pending] = await tx
    .select({ id: checks.id })
    .from(checks)
    .where(
      and(
        eq(checks.organizationId, organizationId),
        eq(checks.kind, Kind.SUBSCRIPTION),
        inArray(checks.status, [Status.PENDING, Status.CREATING, Status.REVIEW])
      )
    )
    .limit(1)
    .for('share');
  const [applied] = await tx
    .select({ id: usages.id })
    .from(usages)
    .where(
      and(
        eq(usages.userId, userId),
        isNull(usages.removedAt),
        isNull(usages.usedAt),
        or(isNull(usages.expiresAt), gt(usages.expiresAt, now))
      )
    )
    .limit(1)
    .for('share');
  const [claimed] = await tx.execute(
    sql`SELECT id FROM public.saas_membership_decisions WHERE user_id=${userId} AND action IN ('discount','bonus') LIMIT 1 FOR SHARE`
  );
  const currentPrice =
    plan &&
    plan.id === sub.planId &&
    paymentCurrency(plan.currency) === receipt.currency
      ? getPlanIntervalPrice(plan, sub.interval)
      : undefined;
  const clear = Boolean(
    currentPrice &&
    !pending &&
    !applied &&
    !(await hasBillingContinuityHold(tx, organizationId))
  );
  const discounted = prior?.discounted ?? false;
  const nextInterval = prior?.next_interval ?? sub.interval;
  // An offer can promise its price for every renewal of the interval it was sold with.
  const price =
    prior?.next_amount ?? locked ?? currentPrice ?? receipt.amountCents;
  const regularPrice =
    plan && isBillingInterval(nextInterval)
      ? ((nextInterval === sub.interval ? locked : null) ??
        getPlanIntervalPrice(plan, nextInterval))
      : undefined;
  const priceCurrent =
    !!regularPrice &&
    (discounted
      ? reduced(regularPrice, configured.discountPercent)
      : regularPrice) === price &&
    (!prior || prior.currency === receipt.currency);
  const renewable = Boolean(
    clear &&
    priceCurrent &&
    !retry &&
    sub.status === State.ACTIVE &&
    sub.currentPeriodEnd > now
  );
  const alternatives =
    renewable && plan
      ? intervals.flatMap((interval) => {
          const amount =
            (interval === sub.interval ? locked : null) ??
            getPlanIntervalPrice(plan, interval);
          return amount && interval !== nextInterval
            ? [
                {
                  interval,
                  price: discounted
                    ? reduced(amount, configured.discountPercent)
                    : amount,
                },
              ]
            : [];
        })
      : [];
  // Both active retention and return before expiry draw on the same unique lifetime offer.
  const canOffer =
    renewable &&
    !claimed &&
    !opening?.offerUsed &&
    !discounted &&
    !(await configured.offerUsed?.(tx, userId));
  const publicTerms = {
    simulated: sub.providerId === provider,
    currency: receipt.currency,
    end,
    interval: sub.interval,
    nextInterval,
    price,
    discounted,
    renewable,
    canceled: sub.cancelAtPeriodEnd,
    failedRenewal: sub.status === State.PAST_DUE || sub.status === State.UNPAID,
    accessSuspended:
      sub.status === State.UNPAID ||
      (sub.status === State.PAST_DUE &&
        sub.currentPeriodEnd <= now &&
        (!sub.gracePeriodEndsAt || sub.gracePeriodEndsAt <= now)),
    pendingRetry:
      !sub.cancelAtPeriodEnd &&
      retry?.retry_at &&
      Date.parse(retry.retry_at) + 86400000 > now.getTime()
        ? new Date(retry.retry_at).toISOString()
        : null,
    alternatives,
    bonus:
      canOffer &&
      !sub.cancelAtPeriodEnd &&
      getBillingConfig().mode === 'subscription-tokens'
        ? configured.bonus
        : null,
    discountPrice:
      canOffer && price > 1 ? reduced(price, configured.discountPercent) : null,
  };
  const version = last?.sequence_no ?? 0;
  const quote = digest([
    ...(scope.browserId !== undefined ? [scope.browserId] : []),
    scope.userId,
    scope.organizationId,
    sub.id,
    sub.status,
    sub.providerSubscriptionId,
    sub.planId,
    receipt.id,
    ...(retry ? [retry.id] : []),
    version,
    publicTerms,
  ]);
  return {
    sub,
    version,
    view: { ...publicTerms, quote },
    clear,
    priceCurrent,
    now,
    prior,
    retry,
    plan,
  };
}
function reduced(amount: number, percent: number) {
  return Math.max(1, Math.floor((amount * (100 - percent)) / 100));
}
export async function membershipTerms(db: DrizzleDB, scope: DecisionOwner) {
  const configured = policy();
  if (!configured) return null;
  return db.transaction(async (tx) => {
    await lockOwner(tx, scope);
    await checkDecisionBrowser(tx, scope);
    const current = await terms(tx, scope, configured);
    await checkDecisionBrowser(tx, scope);
    return policy() === configured ? (current?.view ?? null) : null;
  });
}
export async function decideMembership(
  db: DrizzleDB,
  scope: DecisionOwner,
  raw: Decision
) {
  const configured = policy();
  if (!configured) hold();
  const input = decisionSchema.parse(raw);
  const { organizationId, userId } = scope;
  let balance: number | undefined;
  const result = await withUserWrite(db, userId, async (tx) => {
    await lockOwner(tx, scope);
    await checkDecisionBrowser(tx, scope);
    const [existing] = await tx.execute<{
      same_feedback: boolean;
      action: string;
      quote: string;
      next_interval: string;
      user_id: string;
      organization_id: string;
    }>(
      sql`SELECT action,quote,next_interval,user_id,organization_id,
        cancellation_reason IS NOT DISTINCT FROM ${input.feedback?.reason ?? null} AND
        cancellation_note IS NOT DISTINCT FROM ${input.feedback?.note ?? null} AS same_feedback
        FROM public.saas_membership_decisions WHERE id=${input.id} LIMIT 1 FOR SHARE`
    );
    if (existing) {
      if (
        existing.user_id !== userId ||
        existing.organization_id !== organizationId ||
        existing.quote !== input.quote ||
        existing.action !== input.action ||
        !existing.same_feedback ||
        (input.interval && input.interval !== existing.next_interval)
      )
        conflict();
      return { replayed: true };
    }
    const current = await terms(tx, scope, configured);
    if (!current || current.view.quote !== input.quote) conflict();
    const { sub, version, view } = current;
    const cancel = input.action === 'cancel';
    if (!cancel) {
      if (!view.renewable) hold();
      await assertCheckoutAllowed(organizationId, 'checkout', {
        kind: Kind.SUBSCRIPTION,
        tx,
      });
    }
    let interval = view.nextInterval,
      amount = view.price,
      discounted = view.discounted;
    switch (input.action) {
      case 'cancel':
        if (view.canceled) conflict();
        if (input.feedback && view.failedRenewal) conflict();
        break;
      case 'resume':
        if (!view.canceled) conflict();
        break;
      case 'change': {
        const option = view.alternatives.find(
          (item) => item.interval === input.interval
        );
        if (!option) conflict();
        interval = option.interval;
        amount = option.price;
        break;
      }
      case 'bonus':
        if (!view.bonus) hold();
        break;
      case 'discount':
        if (!view.discountPrice) hold();
        amount = view.discountPrice;
        discounted = true;
        break;
    }
    const [updated] = await tx
      .update(subs)
      .set({
        cancelAtPeriodEnd: cancel,
        updatedAt: current.now,
        ...(cancel && view.failedRenewal
          ? {
              gracePeriodEndsAt:
                sub.status === State.PAST_DUE && sub.gracePeriodEndsAt
                  ? new Date(
                      Math.min(
                        sub.gracePeriodEndsAt.getTime(),
                        Date.parse(view.end) + normalLapseMs
                      )
                    )
                  : null,
            }
          : {}),
      })
      .where(
        and(
          eq(subs.id, sub.id),
          eq(subs.organizationId, organizationId),
          eq(subs.providerId, sub.providerId),
          eq(subs.status, sub.status),
          eq(subs.cancelAtPeriodEnd, view.canceled),
          sql`${subs.currentPeriodEnd}=${view.end}::timestamp`,
          cancel
            ? undefined
            : sql`${subs.currentPeriodEnd}>clock_timestamp() AT TIME ZONE 'UTC'`
        )
      )
      .returning({ id: subs.id });
    if (!updated) conflict();
    await tx.execute(sql`INSERT INTO public.saas_membership_decisions(id,user_id,organization_id,subscription_id,sequence_no,action,quote,period_end,next_interval,currency,next_amount,discounted,cancellation_reason,cancellation_note)
 VALUES(${input.id},${userId},${organizationId},${sub.id},${version + 1},${input.action},${input.quote},${view.end}::timestamp,${interval},${view.currency},${amount},${discounted},${input.feedback?.reason ?? null},${input.feedback?.note ?? null})`);
    if (input.action === 'bonus' && view.bonus)
      balance = await addTokens(
        organizationId,
        view.bonus,
        'cancellation_bonus',
        { subscriptionId: sub.id },
        { tx, transactionId: input.id, bucket: 'purchased' }
      );
    if (policy() !== configured) hold();
    await checkDecisionBrowser(tx, scope);
    return { replayed: false };
  });
  if (balance !== undefined) broadcastTokenBalance(organizationId, balance);
  return result;
}
async function installed(tx: DbClient) {
  const [table] = await tx.execute<{ ok: boolean }>(
    sql`SELECT to_regclass('public.saas_membership_decisions') IS NOT NULL AS ok LIMIT 1`
  );
  return table?.ok === true;
}
// Export and erasure also run during upgrades on installations with only SQL 0005.
async function hasFeedbackColumns(tx: DbClient) {
  const [row] = await tx.execute<{
    ok: boolean;
  }>(sql`SELECT count(*)=2 AS ok FROM pg_catalog.pg_attribute
    WHERE attrelid=to_regclass('public.saas_membership_decisions') AND NOT attisdropped
    AND attname IN ('cancellation_reason','cancellation_note')`);
  return row?.ok === true;
}
export async function eraseMembershipDecisions(tx: Tx, userId: string) {
  if (await installed(tx))
    await tx.execute(
      sql`UPDATE public.saas_membership_decisions SET user_id=NULL${(await hasFeedbackColumns(tx)) ? sql`,cancellation_reason=NULL,cancellation_note=NULL` : sql``} WHERE user_id=${userId}`
    );
}
export async function exportMembershipDecisions(db: DbClient, userId: string) {
  if (!(await installed(db))) return [];
  const feedback = (await hasFeedbackColumns(db))
    ? sql`,cancellation_reason,cancellation_note`
    : sql``;
  const [info] = await db.execute<{ ok: boolean }>(
    sql`SELECT to_regclass('public.saas_local_renewal_attempts') IS NOT NULL AS ok LIMIT 1`
  );
  const history = info?.ok
    ? sql`,(SELECT coalesce(jsonb_agg(jsonb_build_object('reason',attempt.reason,'failures',attempt.failures,'recordedAt',attempt.recorded_at,'retryAt',attempt.retry_at) ORDER BY attempt.recorded_at),'[]'::jsonb)
   FROM public.saas_local_renewal_attempts attempt WHERE attempt.decision_id=saas_membership_decisions.id) AS attempts`
    : sql``;
  const all = [];
  let after = '';
  for (;;) {
    const rows = await db.execute<{ id: string }>(
      sql`SELECT id,action,period_end,next_interval,next_amount,currency,discounted,created_at${feedback}${history} FROM public.saas_membership_decisions WHERE user_id=${userId} AND id>${after} ORDER BY id LIMIT 250`
    );
    all.push(...rows);
    const last = rows.at(-1);
    if (!last || rows.length < 250) return all;
    after = last.id;
  }
}

// Test-only, server-owned. No cron, browser or callback supplies these outcomes.
// The subscription lock and predecessor check serialize cancellation, failure and settlement.
export async function recordLocalRenewalFailure(
  db: DrizzleDB,
  scope: Owner,
  raw: z.input<typeof renewalFailure>
) {
  assertHarness();
  const configured = policy();
  if (!configured) hold();
  const input = renewalFailure.parse(raw);
  const evidence = digest([scope.userId, scope.organizationId, input]);
  return withUserWrite(db, scope.userId, async (tx) => {
    await lockOwner(tx, scope);
    await lockAttempt(tx, input.reference);
    const [previous] = await tx.execute<{
      evidence: string;
      user_id: string | null;
      organization_id: string;
    }>(
      sql`SELECT a.evidence,d.user_id,d.organization_id FROM public.saas_local_renewal_attempts a
       JOIN public.saas_membership_decisions d ON d.id=a.decision_id
       WHERE a.id=${input.reference} LIMIT 1 FOR SHARE`
    );
    if (previous) {
      if (
        previous.user_id !== scope.userId ||
        previous.organization_id !== scope.organizationId ||
        previous.evidence !== evidence
      )
        conflict();
      return { replayed: true };
    }
    const [paid] = await tx
      .select({ id: grants.id })
      .from(grants)
      .where(
        and(
          eq(grants.providerId, provider),
          eq(grants.paymentReference, 'local-renewal:' + input.reference)
        )
      )
      .limit(1);
    if (paid) conflict();
    const current = await terms(tx, scope, configured);
    if (
      !current ||
      (input.reason !== 'revoked' &&
        (!current.clear || !current.priceCurrent)) ||
      !current.prior ||
      current.prior.id !== input.decisionId
    )
      hold();
    const { sub, now, retry } = current;
    const end = sub.currentPeriodEnd;
    if (
      !end ||
      sub.id !== input.subscriptionId ||
      sub.cancelAtPeriodEnd ||
      (retry?.id ?? null) !== input.previousAttemptId ||
      input.reference === (input.previousAttemptId ?? input.decisionId) ||
      sub.status !==
        (retry
          ? retry.failures >= 3
            ? State.UNPAID
            : State.PAST_DUE
          : State.ACTIVE) ||
      retryWindow(end, now, retry) === null
    )
      hold();
    if (input.reason !== 'revoked')
      await assertCheckoutAllowed(scope.organizationId, 'checkout', {
        kind: Kind.SUBSCRIPTION,
        tx,
      });
    const plan = planLocalRetry(
      now,
      end,
      retry?.failures ?? 0,
      input.reason,
      input.preferredHourUTC
    );
    const [updated] = await tx
      .update(subs)
      .set({
        status: plan.grace ? State.PAST_DUE : State.UNPAID,
        gracePeriodEndsAt: plan.grace,
        cancelAtPeriodEnd: !plan.retryAt,
        updatedAt: now,
      })
      .where(
        and(
          eq(subs.id, sub.id),
          eq(subs.organizationId, scope.organizationId),
          eq(subs.providerId, provider),
          eq(subs.cancelAtPeriodEnd, false),
          eq(subs.status, sub.status),
          eq(subs.currentPeriodEnd, end)
        )
      )
      .returning({ id: subs.id });
    if (!updated) conflict();
    await tx.execute(sql`INSERT INTO public.saas_local_renewal_attempts
     (id,decision_id,predecessor,evidence,reason,failures,recorded_at,retry_at) VALUES
     (${input.reference},${input.decisionId},${input.previousAttemptId ?? input.decisionId},${evidence},
      ${input.reason},${plan.failures},${now.toISOString()},${plan.retryAt?.toISOString() ?? null})`);
    if (policy() !== configured) hold();
    return { replayed: false };
  });
}

const settlement = z
  .object({
    reference: z.string().uuid().toLowerCase(),
    previousAttemptId: z.string().uuid().toLowerCase().optional(),
    decisionId: z.string().uuid(),
    subscriptionId: z.string().uuid(),
    amountCents: z.number().int().min(1).max(2147483647),
    currency: z.string().regex(/^[a-z]{3}$/),
    paidAt: z.date(),
  })
  .strict();

export function renewalDigest(
  { userId, organizationId }: Owner,
  input: z.infer<typeof settlement>
) {
  return digest([
    userId,
    organizationId,
    input.subscriptionId,
    input.reference,
    input.decisionId,
    input.amountCents,
    input.currency,
    input.paidAt.toISOString(),
    ...(input.previousAttemptId ? [input.previousAttemptId] : []),
  ]);
}

// Trusted local test harness only. There is deliberately no customer route or provider call.
export async function settleLocalRenewal(
  db: DrizzleDB,
  scope: Owner,
  raw: z.input<typeof settlement>
) {
  assertHarness();
  const configured = policy(),
    config = getBillingConfig();
  if (
    !configured ||
    config.rollingTokenGrant ||
    config.planTokenValidityMonths ||
    config.resetBalanceOnGrant ||
    config.yearlyTokenGrant === 'upfront'
  )
    hold();
  const input = settlement.parse(raw);
  const { userId, organizationId } = scope;
  const reference = 'local-renewal:' + input.reference;
  const evidence = renewalDigest(scope, input);
  let balance: number | undefined;
  const result = await withUserWrite(db, userId, async (tx) => {
    await lockOwner(tx, scope);
    await lockAttempt(tx, input.reference);
    const [failed] = await tx.execute(
      sql`SELECT id FROM public.saas_local_renewal_attempts WHERE id=${input.reference} LIMIT 1`
    );
    if (failed) conflict();
    const [prior] = await tx
      .select()
      .from(grants)
      .where(
        and(
          eq(grants.providerId, provider),
          eq(grants.paymentReference, reference)
        )
      )
      .limit(1)
      .for('share');
    if (prior) {
      if (
        prior.organizationId !== organizationId ||
        prior.subscriptionId !== input.subscriptionId ||
        prior.currency !== input.currency ||
        prior.amountCents !== input.amountCents ||
        prior.paidAt.getTime() !== input.paidAt.getTime()
      )
        conflict();
      const [same] = await tx.execute(
        sql`SELECT id FROM public.saas_membership_decisions WHERE id=${prior.id} AND action='settled' AND user_id=${userId} AND organization_id=${organizationId} AND subscription_id=${input.subscriptionId} AND quote=${evidence} LIMIT 1 FOR SHARE`
      );
      if (!same) conflict();
      await assertPaymentGrantLedger(tx, prior);
      return { replayed: true };
    }
    const current = await terms(tx, scope, configured);
    if (
      !current ||
      !current.clear ||
      !current.plan ||
      !current.prior ||
      current.prior.id !== input.decisionId
    )
      hold();
    const { sub, version, view, now, plan, retry } = current;
    const start = sub.currentPeriodEnd;
    const due = start ? retryWindow(start, now, retry) : null;
    if (
      !start ||
      sub.id !== input.subscriptionId ||
      sub.cancelAtPeriodEnd ||
      retry?.id !== input.previousAttemptId ||
      sub.status !==
        (retry
          ? retry.failures >= 3
            ? State.UNPAID
            : State.PAST_DUE
          : State.ACTIVE) ||
      due === null ||
      input.paidAt.getTime() < due ||
      input.paidAt > now ||
      view.currency !== input.currency ||
      view.price !== input.amountCents ||
      current.prior.currency !== input.currency ||
      !isBillingInterval(view.nextInterval)
    )
      hold();
    const end = addMonthsClamped(
      start,
      billingIntervalMonths(view.nextInterval)
    );
    end.setUTCMilliseconds(start.getUTCMilliseconds());
    const price = getPlanIntervalPrice(plan, view.nextInterval);
    if (
      !price ||
      end <= now ||
      (view.discounted ? reduced(price, configured.discountPercent) : price) !==
        view.price
    )
      hold();
    await assertCheckoutAllowed(organizationId, 'checkout', {
      kind: Kind.SUBSCRIPTION,
      tx,
    });
    const [overlap] = await tx
      .select({ id: grants.id })
      .from(grants)
      .where(
        and(eq(grants.subscriptionId, sub.id), gt(grants.periodEnd, start))
      )
      .limit(1)
      .for('share');
    if (overlap) hold();
    const tokens =
      config.mode === 'subscription-tokens'
        ? z
            .number()
            .int()
            .min(0)
            .max(10000000)
            .parse(plan.monthlyTokens ?? 0)
        : 0;
    const id = randomUUID(),
      ledgerId = tokens ? randomUUID() : null;
    const [updated] = await tx
      .update(subs)
      .set({
        interval: view.nextInterval,
        status: State.ACTIVE,
        currentPeriodStart: start,
        currentPeriodEnd: end,
        gracePeriodEndsAt: null,
        lastGrantPeriodKey: tokens ? start.toISOString().slice(0, 10) : null,
        updatedAt: now,
      })
      .where(
        and(
          eq(subs.id, sub.id),
          eq(subs.organizationId, organizationId),
          eq(subs.providerId, provider),
          eq(subs.status, sub.status),
          eq(subs.cancelAtPeriodEnd, false),
          eq(subs.currentPeriodEnd, start)
        )
      )
      .returning({ id: subs.id });
    if (!updated) conflict();
    await tx.insert(grants).values({
      id,
      organizationId,
      providerId: provider,
      paymentReference: reference,
      subscriptionId: sub.id,
      planId: sub.planId,
      interval: view.nextInterval,
      periodStart: start,
      periodEnd: end,
      amountCents: view.price,
      currency: view.currency,
      paidAt: input.paidAt,
      tokenAmount: tokens,
      tokenBucket: 'plan',
      ledgerId,
    });
    if (ledgerId)
      balance = await addTokens(
        organizationId,
        tokens,
        'subscription_grant',
        {
          paymentGrantId: id,
          planId: sub.planId,
          subscriptionId: sub.id,
          paymentReference: reference,
          providerId: provider,
        },
        { tx, bucket: 'plan', transactionId: ledgerId }
      );
    await tx.execute(sql`INSERT INTO public.saas_membership_decisions(id,user_id,organization_id,subscription_id,sequence_no,action,quote,period_end,next_interval,currency,next_amount,discounted)
 VALUES(${id},${userId},${organizationId},${sub.id},${version + 1},'settled',${evidence},${end.toISOString()}::timestamp,${view.nextInterval},${view.currency},${price},false)`);
    if (policy() !== configured || getBillingConfig() !== config) hold();
    return { replayed: false };
  });
  if (balance !== undefined) broadcastTokenBalance(organizationId, balance);
  return result;
}
