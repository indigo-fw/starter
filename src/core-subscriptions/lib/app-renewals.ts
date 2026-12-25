/**
 * Renewals of memberships whose processor only charges a stored card on request.
 * Runs with the hourly dunning job. A charge is reserved in the same transaction
 * that reads the membership, so a cancellation either stops it or comes after it,
 * and an outcome that is not known is asked for, never charged again.
 */
import { assertCheckoutAllowed } from './account-policy';
import { APP_RENEWED_PROVIDERS, renewedByApp, renewing } from './app-renewed';
import {
  billingMailDate,
  billingMailTarget,
  billingOwner,
  billingRevision,
} from './billing-email';
import {
  normalLapseMs,
  planLocalRetry,
  retryLimitMs,
} from './local-renewal-attempts';
import { lockSubscriptionAccount } from './lock-subscription-account';
import { inOpeningTerm, openingPrice, readOpeningTerm } from './opening-terms';
import { getPlanIntervalPrice, isBillingInterval } from './plan-interval';
import {
  FREE_TRIAL_PROVIDER,
  lockMembershipCheckout,
} from './replaceable-membership';
import { expireDueReverseTrials } from './reverse-trial';
import {
  type SQL,
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm';

import { isPrimaryBiller } from '@/core-payments/lib/payment-mode';
import type { RenewalProvider } from '@/core-payments/types/payment';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import {
  saasSubscriptionCheckouts as checkouts,
  saasSubscriptionPaymentGrants as grants,
  saasSubscriptions as subs,
} from '@/core-subscriptions/schema/subscriptions';
import {
  BillingCheckoutKind,
  SubscriptionCheckoutStatus,
} from '@/core-subscriptions/types/checkout';
import { accountMailLocale } from '@/core/lib/email/account-locale';
import { sendStaffAlert } from '@/core/lib/email/staff-alert';
import { localHour } from '@/core/lib/infra/datetime';
import { createLogger } from '@/core/lib/infra/logger';
import { paymentCurrency } from '@/core/lib/payment-currency';
import {
  NotificationCategory,
  NotificationType,
} from '@/core/types/notifications';
import { type DrizzleDBOrTx, db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member } from '@/server/db/schema/organization';

const log = createLogger('app-renewals');
const HOUR = 3_600_000;
const BATCH = 200;
const LIVE = ['active', 'past_due', 'unpaid'];
/** Retries go out in the morning of the customer, when cards are funded and mail is read. */
const RETRY_LOCAL_HOUR = 10;
/** More paid renewals than this in a day means something charges in a loop. */
const MAX_PAID_PER_DAY = 2;

/** A started purchase holds back a renewal this long, so the two cannot both be paid. */
const PURCHASE_WAIT = 24 * HOUR;
/** A member without a card is asked again this long before the paid time ends. */
const CARD_REMINDER = 7 * 24 * HOUR;

type Mail = {
  template: 'renewal-failed' | 'renewal-suspended' | 'renewal-card-needed';
  planName: string;
  amountCents: number;
  currency: string;
  /** Next attempt, or the end of the paid time. */
  date: Date;
};
type Notice = {
  organizationId: string;
  title: string;
  body: string;
  mail?: Mail;
};
type Step =
  | { kind: 'charge'; id: string }
  | { kind: 'alert'; reason: string }
  | { kind: 'done'; notice?: Notice };

async function alert(reason: string, subscriptionId: string) {
  log.error(reason, { subscriptionId });
  await sendStaffAlert('membership-renewal', new Error(reason), undefined, {
    kind: 'processor',
    diagnostics: { subscriptionId },
  });
}

async function soleOwner(tx: DrizzleDBOrTx, organizationId: string) {
  const owners = await tx
    .select({ id: user.id, banned: user.banned, timezone: user.timezone })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      and(eq(member.organizationId, organizationId), eq(member.role, 'owner'))
    )
    .limit(2);
  return owners.length === 1 ? owners[0] : undefined;
}

function retryHourUTC(timezone: string | null | undefined, now: Date) {
  const offset = localHour(timezone, now) - now.getUTCHours();
  return (((RETRY_LOCAL_HOUR - offset) % 24) + 24) % 24;
}

/** Interval and price of the next term, as the customer last saw them. */
async function nextTerms(
  tx: DrizzleDBOrTx,
  sub: typeof subs.$inferSelect,
  end: Date,
  renewals: RenewalProvider
) {
  const plan = getSubscriptionsDeps().getPlan(sub.planId);
  const opening = await readOpeningTerm(tx, sub.id);
  const [receipt] = await tx
    .select({ currency: grants.currency })
    .from(grants)
    .where(eq(grants.subscriptionId, sub.id))
    .orderBy(desc(grants.periodEnd))
    .limit(1);
  const paid = receipt ?? opening;
  if (
    !plan ||
    !paid ||
    !isBillingInterval(sub.interval) ||
    paymentCurrency(plan.currency) !== paid.currency
  )
    return null;
  const [decision] = await tx.execute<{
    next_interval: string;
    next_amount: number;
    currency: string;
  }>(
    sql`SELECT next_interval,next_amount,currency FROM public.saas_membership_decisions
        WHERE subscription_id=${sub.id} AND organization_id=${sub.organizationId}
          AND period_end=${end.toISOString()}::timestamp
        ORDER BY sequence_no DESC LIMIT 1`
  );
  if (decision) {
    if (
      !isBillingInterval(decision.next_interval) ||
      decision.currency !== paid.currency
    )
      return null;
    return {
      plan,
      interval: decision.next_interval,
      amountCents: Number(decision.next_amount),
      currency: paid.currency,
    };
  }
  const amountCents =
    openingPrice(opening, sub, sub.interval) ||
    (sub.providerSubscriptionId &&
      (await renewals.lockedPrice(
        tx,
        sub.providerSubscriptionId,
        sub.interval
      ))) ||
    getPlanIntervalPrice(plan, sub.interval);
  return amountCents
    ? { plan, interval: sub.interval, amountCents, currency: paid.currency }
    : null;
}

async function stop(tx: DrizzleDBOrTx, id: string, now: Date) {
  await tx
    .update(subs)
    .set({
      status: 'unpaid',
      cancelAtPeriodEnd: true,
      gracePeriodEndsAt: null,
      updatedAt: now,
    })
    .where(eq(subs.id, id));
}

/** Decide the next step of one membership under its account lock. */
async function plan(
  id: string,
  organizationId: string,
  renewals: RenewalProvider,
  now: Date
): Promise<Step> {
  return db.transaction(async (tx) => {
    await lockMembershipCheckout(tx, organizationId);
    await lockSubscriptionAccount(tx, organizationId);
    const [sub] = await tx
      .select()
      .from(subs)
      .where(and(eq(subs.id, id), eq(subs.organizationId, organizationId)))
      .limit(1)
      .for('update');
    const end = sub?.currentPeriodEnd;
    if (
      !sub?.providerSubscriptionId ||
      !end ||
      end > now ||
      sub.cancelAtPeriodEnd ||
      !LIVE.includes(sub.status)
    )
      return { kind: 'done' };
    const name = getSubscriptionsDeps().getPlan(sub.planId)?.name ?? sub.planId;
    const charges = await renewals.list(tx, sub.id, end);
    const open =
      charges.find((charge) => charge.status === 'paid') ??
      charges.find((charge) => charge.status === 'open');
    // A paid charge here was not delivered yet, an open one has no answer yet.
    if (open) return { kind: 'charge', id: open.id };

    // A purchase of the other payment mode ends by itself. Its card is unknown here.
    if (
      sub.providerSubscriptionId &&
      !(await renewals.chargeable(
        tx,
        organizationId,
        sub.providerSubscriptionId
      ))
    )
      return { kind: 'done' };
    const term = await readOpeningTerm(tx, sub.id);
    const opening = inOpeningTerm(term, sub) ? term : null;
    // The former biller had already moved this charge.
    if (!charges.length && opening?.chargeAfter && opening.chargeAfter > now)
      return { kind: 'done' };
    // Once per suspension, like the pause itself.
    const suspended = async (): Promise<Mail | undefined> => {
      const terms =
        sub.status === 'unpaid'
          ? null
          : await nextTerms(tx, sub, end, renewals);
      return terms
        ? {
            template: 'renewal-suspended',
            planName: name,
            amountCents: terms.amountCents,
            currency: terms.currency,
            date: end,
          }
        : undefined;
    };

    const owner = await soleOwner(tx, organizationId);
    const last = charges.at(-1);
    if (last && !last.retry) {
      const failures =
        charges.findLast((charge) => charge.retry)?.retry?.failures ??
        opening?.failures ??
        0;
      const next = planLocalRetry(
        now,
        end,
        failures,
        last.outage ? 'outage' : last.soft ? 'soft' : 'permanent',
        retryHourUTC(owner?.timezone, now)
      );
      await renewals.saveRetry(tx, last.id, {
        failures: next.failures,
        at: next.retryAt,
        revokesAccess: !next.grace,
      });
      if (!next.retryAt) await stop(tx, sub.id, now);
      else
        await tx
          .update(subs)
          .set({
            status: next.grace ? 'past_due' : 'unpaid',
            gracePeriodEndsAt: next.grace,
            updatedAt: now,
          })
          .where(eq(subs.id, sub.id));
      // The bank did not refuse anything, so there is nothing for the customer to do.
      if (last.outage && next.retryAt) return { kind: 'done' };
      const terms = next.grace ? await nextTerms(tx, sub, end, renewals) : null;
      const mail: Mail | undefined = next.grace
        ? terms
          ? {
              template: 'renewal-failed',
              planName: name,
              amountCents: terms.amountCents,
              currency: terms.currency,
              date: next.retryAt,
            }
          : undefined
        : await suspended();
      return {
        kind: 'done',
        notice: {
          organizationId,
          title: next.retryAt ? 'Renewal payment failed' : 'Membership ended',
          body: !next.retryAt
            ? `Your ${name} membership could not be renewed and has ended. You can start a new one at any time.`
            : next.grace
              ? `Your card was declined for the ${name} renewal. We will try again on ${next.retryAt.toISOString().slice(0, 10)}. Your access continues until then.`
              : `Your card was declined again for the ${name} renewal, so your access is paused. We will try once more on ${next.retryAt.toISOString().slice(0, 10)}.`,
          mail,
        },
      };
    }
    if (last?.retry && (!last.retry.at || last.retry.at > now))
      return { kind: 'done' };

    // Nobody to charge, or a term that ended too long ago to be charged for.
    if (
      !owner ||
      owner.banned ||
      now.getTime() - end.getTime() >= retryLimitMs
    ) {
      await stop(tx, sub.id, now);
      return { kind: 'done' };
    }
    const [purchase] = await tx
      .select({ id: checkouts.id })
      .from(checkouts)
      .where(
        and(
          eq(checkouts.organizationId, organizationId),
          eq(checkouts.kind, BillingCheckoutKind.SUBSCRIPTION),
          inArray(checkouts.status, [
            SubscriptionCheckoutStatus.CREATING,
            SubscriptionCheckoutStatus.PENDING,
            SubscriptionCheckoutStatus.REVIEW,
          ]),
          gt(checkouts.createdAt, new Date(now.getTime() - PURCHASE_WAIT))
        )
      )
      .limit(1);
    if (purchase) return { kind: 'done' };
    // Includes the block while another biller still collects for this account.
    await assertCheckoutAllowed(organizationId, 'checkout', {
      kind: BillingCheckoutKind.SUBSCRIPTION,
      userId: owner.id,
      tx,
    });
    const paidToday = await renewals.countPaid(
      tx,
      organizationId,
      new Date(now.getTime() - 24 * HOUR)
    );
    if (paidToday >= MAX_PAID_PER_DAY)
      return {
        kind: 'alert',
        reason: 'Too many renewals for one account in a day, charging stopped',
      };
    const terms = await nextTerms(tx, sub, end, renewals);
    if (!terms)
      return {
        kind: 'alert',
        reason: 'Renewal price or currency cannot be established',
      };
    const reserved = await renewals.reserve(tx, {
      organizationId,
      userId: owner.id,
      subscriptionId: sub.id,
      providerSubscriptionId: sub.providerSubscriptionId,
      termEnd: end,
      number: charges.length + 1,
      planId: sub.planId,
      interval: terms.interval,
      amountCents: terms.amountCents,
      currency: terms.currency,
      description: `${terms.plan.name} renewal (${terms.interval})`,
    });
    if (reserved) return { kind: 'charge', id: reserved };
    const mail = await suspended();
    await stop(tx, sub.id, now);
    return {
      kind: 'done',
      notice: {
        organizationId,
        title: 'Membership ended',
        body: `Your ${name} membership could not be renewed because there is no usable card. You can start a new one at any time.`,
        mail,
      },
    };
  });
}

async function sendMail(
  subscriptionId: string,
  organizationId: string,
  mail: Mail
) {
  const target = billingMailTarget('/account/billing');
  if (!target) return;
  const owners = await db
    .select({
      id: user.id,
      email: user.email,
      lang: user.lang,
      timezone: user.timezone,
      revision: billingRevision(),
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .innerJoin(
      subs,
      and(
        eq(subs.id, subscriptionId),
        eq(subs.organizationId, member.organizationId)
      )
    )
    .where(billingOwner(organizationId))
    .limit(2);
  const [owner] = owners;
  if (!owner || owners.length !== 1) return;
  const locale = accountMailLocale(owner.lang);
  await target.enqueue(() =>
    getSubscriptionsDeps().enqueueTemplateEmail(
      owner.email,
      mail.template,
      {
        planName: mail.planName,
        amount: new Intl.NumberFormat(locale, {
          style: 'currency',
          currency: mail.currency.toUpperCase(),
        }).format(mail.amountCents / 100),
        date: billingMailDate(mail.date, owner.lang, owner.timezone),
        billingUrl: target.url,
      },
      {
        accountId: owner.id,
        locale,
        ownerOrganizationId: organizationId,
        ownerRevision: owner.revision,
      }
    )
  );
}

async function notify(
  subscriptionId: string,
  { organizationId, title, body, mail }: Notice
) {
  getSubscriptionsDeps().sendOrgNotification(organizationId, {
    title,
    body,
    type: NotificationType.WARNING,
    category: NotificationCategory.BILLING,
    actionUrl: '/account/billing',
  });
  if (mail)
    await sendMail(subscriptionId, organizationId, mail).catch(() =>
      log.error('Renewal email could not be queued', { subscriptionId })
    );
}

/**
 * A membership can be taken over without a card that may be charged. The member is
 * told in time, because nothing else would say that it is going to end.
 */
async function requestMissingCards(now: Date) {
  const reminder = `${CARD_REMINDER / 1000} seconds`;
  const instant = sql`${now.toISOString()}::timestamp`;
  let after = '';
  for (;;) {
    const rows = await db.execute<{
      id: string;
      organization_id: string;
      provider_id: string;
      provider_subscription_id: string;
    }>(
      sql`SELECT s.id,s.organization_id,s.provider_id,s.provider_subscription_id
          FROM public.saas_opening_terms o JOIN public.saas_subscriptions s ON s.id=o.subscription_id
          WHERE s.current_period_end=o.period_end AND s.status IN ('active','past_due')
            AND NOT s.cancel_at_period_end AND s.provider_subscription_id IS NOT NULL
            AND greatest(s.current_period_end,s.grace_period_ends_at)>${instant} AND s.id>${after}
            AND (o.card_requested_at IS NULL OR (o.card_requested_at<o.period_end-${reminder}::interval
              AND ${instant}>=o.period_end-${reminder}::interval))
          ORDER BY s.id LIMIT ${BATCH}`
    );
    for (const row of rows) {
      try {
        const provider = await getSubscriptionsDeps().getProvider?.(
          row.provider_id
        );
        if (!provider?.renewals) continue;
        const { renewals } = provider;
        const notice = await db.transaction(
          async (tx): Promise<Notice | null> => {
            await lockSubscriptionAccount(tx, row.organization_id);
            const [sub] = await tx
              .select()
              .from(subs)
              .where(eq(subs.id, row.id))
              .limit(1)
              .for('update');
            const end = sub?.currentPeriodEnd;
            if (
              !sub ||
              !end ||
              sub.cancelAtPeriodEnd ||
              !['active', 'past_due'].includes(sub.status) ||
              !(await renewals.chargeable(
                tx,
                row.organization_id,
                row.provider_subscription_id
              )) ||
              (await renewals.hasCard(
                tx,
                row.organization_id,
                row.provider_subscription_id
              ))
            )
              return null;
            const terms = await nextTerms(tx, sub, end, renewals);
            await tx.execute(
              sql`UPDATE public.saas_opening_terms SET card_requested_at=${instant} WHERE subscription_id=${row.id}`
            );
            const name = terms?.plan.name ?? sub.planId;
            return {
              organizationId: row.organization_id,
              title: 'Add a card to keep your membership',
              body: `Your ${name} membership is paid until ${end.toISOString().slice(0, 10)}, but there is no card to renew it with. Add one in billing. The days you have left are kept.`,
              mail: terms
                ? {
                    template: 'renewal-card-needed',
                    planName: name,
                    amountCents: terms.amountCents,
                    currency: terms.currency,
                    date: end,
                  }
                : undefined,
            };
          }
        );
        if (notice) await notify(row.id, notice);
      } catch (error) {
        log.error('Card request could not run', {
          subscriptionId: row.id,
          error: error instanceof Error ? error.message : 'unknown',
        });
      }
    }
    const last = rows.at(-1);
    if (!last || rows.length < BATCH) return;
    after = last.id;
  }
}

/**
 * The account lock comes first, as everywhere: a trigger on this table takes it
 * too, so a bare update can deadlock with a payment that is being recorded.
 */
async function setGrace(
  id: string,
  organizationId: string,
  only: SQL | undefined,
  value: SQL | null
) {
  await db.transaction(async (tx) => {
    await lockSubscriptionAccount(tx, organizationId);
    await tx
      .update(subs)
      .set({ gracePeriodEndsAt: value })
      .where(and(eq(subs.id, id), only));
  });
}

/** Renew one due membership. Exported for tests. */
export async function renewMembership(
  id: string,
  organizationId: string,
  renewals: RenewalProvider
) {
  // The second pass records the retry after a decline.
  for (let pass = 0; pass < 2; pass++) {
    const step = await plan(id, organizationId, renewals, new Date());
    if (step.kind === 'alert') return alert(step.reason, id);
    if (step.kind === 'done') {
      if (step.notice) await notify(id, step.notice);
      return;
    }
    const status = await renewals.charge(step.id);
    if (status === 'paid') {
      await setGrace(id, organizationId, eq(subs.status, 'active'), null);
      return;
    }
    if (status === 'open') return;
  }
}

export async function runAppRenewals(): Promise<void> {
  await expireDueReverseTrials();
  // A copy of the production environment must never charge a card on its own.
  if (!isPrimaryBiller()) {
    log.info('Renewals skipped: IS_PRIMARY_BILLER is not true here');
    return;
  }
  const other = await getSubscriptionsDeps().findOtherBiller?.();
  if (other) return alert(other, 'all');
  const now = new Date();
  await requestMissingCards(now);
  // The job runs hourly, so a paid term ends a little before its renewal.
  const ending = and(
    renewing(),
    eq(subs.status, 'active'),
    lte(subs.currentPeriodEnd, new Date(now.getTime() + 2 * HOUR)),
    or(
      isNull(subs.gracePeriodEndsAt),
      lte(subs.gracePeriodEndsAt, subs.currentPeriodEnd)
    )
  );
  const bridge = sql`${subs.currentPeriodEnd} + ${normalLapseMs / 1000} * interval '1 second'`;
  const rows = await db
    .select({ id: subs.id, organizationId: subs.organizationId })
    .from(subs)
    .where(ending);
  for (const row of rows)
    await setGrace(row.id, row.organizationId, ending, bridge).catch((error) =>
      log.error('Renewal grace could not be set', {
        subscriptionId: row.id,
        error: error instanceof Error ? error.message : 'unknown',
      })
    );
  let after: { end: string; id: string } | undefined;
  for (;;) {
    const due = await db
      .select({
        id: subs.id,
        organizationId: subs.organizationId,
        providerId: subs.providerId,
        end: sql<string>`${subs.currentPeriodEnd}::text`,
      })
      .from(subs)
      .where(
        and(
          renewing(),
          inArray(subs.status, LIVE),
          lte(subs.currentPeriodEnd, now),
          after &&
            sql`(${subs.currentPeriodEnd},${subs.id})>(${after.end}::timestamp,${after.id})`
        )
      )
      .orderBy(asc(subs.currentPeriodEnd), asc(subs.id))
      .limit(BATCH);
    for (const row of due) {
      const provider = await getSubscriptionsDeps().getProvider?.(
        row.providerId
      );
      if (!provider?.renewals) {
        await alert(
          'A renewal is due but its processor is not configured',
          row.id
        );
        continue;
      }
      try {
        await renewMembership(row.id, row.organizationId, provider.renewals);
      } catch (error) {
        // One account must not hold up the others. The next run tries again.
        log.error('Renewal could not run', {
          subscriptionId: row.id,
          error: error instanceof Error ? error.message : 'unknown',
        });
      }
    }
    const last = due.at(-1);
    if (!last || due.length < BATCH) return;
    after = { end: last.end, id: last.id };
  }
}

/**
 * One account pays for one membership. A new purchase replaces a card membership
 * that would still renew. Bought elsewhere, it only stops the renewal, because
 * the old days are not carried into the new term.
 */
export async function keepOneRenewal(
  organizationId: string,
  subscriptionId: string,
  providerId: string
) {
  await db.transaction(async (tx) => {
    await lockSubscriptionAccount(tx, organizationId);
    const rows = await tx
      .select({ id: subs.id })
      .from(subs)
      .where(
        and(
          eq(subs.organizationId, organizationId),
          inArray(subs.status, LIVE),
          or(
            eq(subs.id, subscriptionId),
            inArray(subs.providerId, APP_RENEWED_PROVIDERS)
          )
        )
      )
      // A delivery can be repeated late, so the newest term wins, not the caller.
      .orderBy(desc(subs.currentPeriodStart), desc(subs.createdAt))
      .for('update');
    if (rows.length > 0)
      await tx
        .update(subs)
        .set({ status: 'upgraded', updatedAt: new Date() })
        .where(
          and(
            eq(subs.organizationId, organizationId),
            eq(subs.providerId, FREE_TRIAL_PROVIDER),
            eq(subs.status, 'trialing')
          )
        );
    const others = rows.slice(1).map((row) => row.id);
    if (others.length === 0) return;
    await tx
      .update(subs)
      .set({
        ...(renewedByApp(providerId) && {
          status: 'upgraded',
          gracePeriodEndsAt: null,
        }),
        cancelAtPeriodEnd: true,
        updatedAt: new Date(),
      })
      .where(
        and(
          inArray(subs.id, others),
          inArray(subs.providerId, APP_RENEWED_PROVIDERS)
        )
      );
  });
}
