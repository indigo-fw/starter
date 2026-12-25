import { runAppRenewals } from './app-renewals';
import { notRenewing } from './app-renewed';
import {
  billingMailDate,
  billingMailTarget,
  billingOwner,
  billingRevision,
} from './billing-email';
import {
  and,
  asc,
  eq,
  gt,
  isNull,
  lte,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm';

import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import { saasSubscriptions } from '@/core-subscriptions/schema/subscriptions';
import { accountMailLocale } from '@/core/lib/email/account-locale';
import { logAudit } from '@/core/lib/infra/audit';
import { localDaysUntil, localHour } from '@/core/lib/infra/datetime';
import { createLogger } from '@/core/lib/infra/logger';
import { db } from '@/server/db';
import { cmsAuditLog } from '@/server/db/schema/audit';
import { user } from '@/server/db/schema/auth';
import { member } from '@/server/db/schema/organization';

const log = createLogger('dunning');
const billingPath = '/account/billing';
// A stale past-due flag or grace deadline cannot end a newer paid term.
// Apply the same predicates at selection and again when writing.
function paidTimeOver(now: Date) {
  return or(
    isNull(saasSubscriptions.currentPeriodEnd),
    lte(saasSubscriptions.currentPeriodEnd, now)
  );
}
function graceOver(now: Date) {
  return or(
    isNull(saasSubscriptions.gracePeriodEndsAt),
    lte(saasSubscriptions.gracePeriodEndsAt, now)
  );
}
function billingTarget() {
  const target = billingMailTarget(billingPath);
  if (!target) log.warn('Skipped billing email without a valid billing site');
  return target;
}

/**
 * Local hours [from, to) during which the expiring reminder may go out, in the
 * org owner's timezone — nobody wants "your plan expires" at 3 AM. Outside the
 * window the subscription is simply skipped this run and picked up by a later
 * one (no audit row is written until a send happens).
 *
 * Assumption: the dunning cron runs often enough to see every timezone inside
 * its window — hourly (`0 * * * *`) is the natural cadence; all dunning checks
 * are idempotent, so running them hourly is safe. A once-a-day cron at a fixed
 * UTC hour only ever opens the window for the zones where that hour lands
 * between 09 and 20 local. The last-chance rule below keeps the rest from being
 * starved: with one local day left the reminder goes out regardless of hour.
 */
export const EXPIRING_SEND_WINDOW = { fromHour: 9, toHour: 20 } as const;
const LAST_CHANCE_DAYS_LEFT = 1;

/** True when `now` falls inside the send window in `timezone` (UTC when unknown). */
export function isWithinSendWindow(
  timezone: string | null | undefined,
  now: Date = new Date()
): boolean {
  const hour = localHour(timezone, now);
  return (
    hour >= EXPIRING_SEND_WINDOW.fromHour && hour < EXPIRING_SEND_WINDOW.toHour
  );
}

/**
 * Use an eligible owner's timezone for daily reminders, else null (→ UTC). One zone per org, because
 * one reminder (and one audit row) goes out per subscription, not per member.
 */
function resolveOrgTimezone(
  members: Array<{ role: string | null; timezone: string | null }>
): string | null {
  const owner = members.find((m) => m.role === 'owner' && m.timezone);
  return owner?.timezone ?? members.find((m) => m.timezone)?.timezone ?? null;
}

/**
 * Check for subscriptions expiring within 7 days and send reminders.
 * Skips if already reminded (checks audit log).
 */
export async function checkExpiringSubscriptions(): Promise<void> {
  const now = new Date();
  const sevenDaysOut = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

  // Page past deferred owners without spending their reminder or the send budget.
  // PostgreSQL timestamps retain microseconds which a JS Date would truncate.
  const pageSize = 200;
  let remaining = 200;
  const page = (after?: { end: string; id: string }) =>
    db
      .select({
        id: saasSubscriptions.id,
        organizationId: saasSubscriptions.organizationId,
        planId: saasSubscriptions.planId,
        providerId: saasSubscriptions.providerId,
        currentPeriodEnd: saasSubscriptions.currentPeriodEnd,
        end: sql<string>`to_char(${saasSubscriptions.currentPeriodEnd},'YYYY-MM-DD"T"HH24:MI:SS.US')`,
      })
      .from(saasSubscriptions)
      .where(
        and(
          after
            ? sql`(${saasSubscriptions.currentPeriodEnd}, ${saasSubscriptions.id}) > (${after.end}::timestamp, ${after.id})`
            : undefined,
          ne(saasSubscriptions.providerId, 'local-test'),
          notRenewing(),
          eq(saasSubscriptions.status, 'active'),
          lte(saasSubscriptions.currentPeriodEnd, sevenDaysOut),
          gt(saasSubscriptions.currentPeriodEnd, now),
          or(
            ne(saasSubscriptions.providerId, 'stripe'),
            eq(saasSubscriptions.cancelAtPeriodEnd, true)
          ),
          notExists(
            db
              .select({ id: cmsAuditLog.id })
              .from(cmsAuditLog)
              .where(
                and(
                  eq(cmsAuditLog.entityType, 'subscription'),
                  eq(cmsAuditLog.entityId, saasSubscriptions.id),
                  eq(cmsAuditLog.action, 'dunning.expiring'),
                  or(
                    sql`${cmsAuditLog.metadata}->>'periodEnd'=to_char(${saasSubscriptions.currentPeriodEnd},'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
                    sql`(${cmsAuditLog.metadata}->>'periodEnd' is null and ${cmsAuditLog.createdAt}>=${saasSubscriptions.currentPeriodEnd} - interval '7 days')`
                  )
                )
              )
          )
        )
      )
      .orderBy(
        asc(saasSubscriptions.currentPeriodEnd),
        asc(saasSubscriptions.id)
      )
      .limit(pageSize);

  let cursor: { end: string; id: string } | undefined;
  while (remaining > 0) {
    const expiring = await page(cursor);
    const last = expiring.at(-1);
    if (!last) break;
    cursor = { end: last.end, id: last.id };
    for (const sub of expiring) {
      if (!sub.currentPeriodEnd) continue;

      // Eligible owners are fetched first. Their timezone sets the
      // org's local day, and they are the recipients once we do send.
      const admins = await db
        .select({
          id: user.id,
          email: user.email,
          lang: user.lang,
          role: member.role,
          timezone: user.timezone,
        })
        .from(member)
        .innerJoin(user, eq(user.id, member.userId))
        .where(billingOwner(sub.organizationId))
        .limit(10);

      const timezone = resolveOrgTimezone(admins);
      const daysLeft = localDaysUntil(timezone, sub.currentPeriodEnd, now);

      if (
        !isWithinSendWindow(timezone, now) &&
        daysLeft > LAST_CHANCE_DAYS_LEFT
      ) {
        log.debug('Expiring reminder deferred: outside local send window', {
          subId: sub.id,
          timezone,
          daysLeft,
        });
        continue;
      }

      const plan = getSubscriptionsDeps().getPlan(sub.planId);
      const expiresIn =
        daysLeft <= 0
          ? 'today'
          : daysLeft === 1
            ? 'tomorrow'
            : `in ${daysLeft} days`;
      const periodEnd = sub.currentPeriodEnd;
      // Serialize the decision with renewals and competing schedulers. Use the exact
      // UTC term, including legacy audit rows only from this term's reminder window.
      const claimed = await db.transaction(async (tx) => {
        const [current] = await tx
          .select({ id: saasSubscriptions.id, revision: billingRevision() })
          .from(saasSubscriptions)
          .where(
            and(
              eq(saasSubscriptions.id, sub.id),
              eq(saasSubscriptions.organizationId, sub.organizationId),
              eq(saasSubscriptions.status, 'active'),
              eq(saasSubscriptions.providerId, sub.providerId),
              ne(saasSubscriptions.providerId, 'local-test'),
              notRenewing(),
              eq(saasSubscriptions.planId, sub.planId),
              or(
                ne(saasSubscriptions.providerId, 'stripe'),
                eq(saasSubscriptions.cancelAtPeriodEnd, true)
              ),
              sql`${saasSubscriptions.currentPeriodEnd}=${sub.end}::timestamp`,
              sql`${saasSubscriptions.currentPeriodEnd} > clock_timestamp() AT TIME ZONE 'UTC'`
            )
          )
          .limit(1)
          .for('update');
        if (!current) return false;
        const [sent] = await tx
          .select({ id: cmsAuditLog.id })
          .from(cmsAuditLog)
          .where(
            and(
              eq(cmsAuditLog.entityType, 'subscription'),
              eq(cmsAuditLog.entityId, sub.id),
              eq(cmsAuditLog.action, 'dunning.expiring'),
              or(
                sql`${cmsAuditLog.metadata}->>'periodEnd' = ${periodEnd.toISOString()}`,
                sql`(${cmsAuditLog.metadata}->>'periodEnd' is null and ${cmsAuditLog.createdAt} >= ${periodEnd.toISOString()}::timestamp - interval '7 days')`
              )
            )
          )
          .limit(1);
        if (sent) return false;
        await tx.insert(cmsAuditLog).values({
          userId: null,
          action: 'dunning.expiring',
          entityType: 'subscription',
          entityId: sub.id,
          metadata: {
            actor: 'system',
            orgId: sub.organizationId,
            daysLeft,
            periodEnd: periodEnd.toISOString(),
          },
        });
        return current;
      });
      if (!claimed) continue;
      remaining--;

      // Send notification to all org members
      getSubscriptionsDeps().sendOrgNotification(sub.organizationId, {
        title: 'Subscription expiring soon',
        body: `Your ${plan?.name ?? sub.planId} plan expires ${expiresIn}. Please renew to avoid service interruption.`,
        actionUrl: billingPath,
      });

      const target = billingTarget();
      for (const admin of admins) {
        if (admin.role !== 'owner') continue;
        if (!target) break;
        target
          .enqueue(() =>
            getSubscriptionsDeps().enqueueTemplateEmail(
              admin.email,
              'subscription-expiring',
              {
                planName: plan?.name ?? sub.planId,
                daysLeft: String(daysLeft),
                expiresIn,
                endsAt: billingMailDate(periodEnd, admin.lang, admin.timezone),
                reminderTimezone: timezone ?? '',
                billingUrl: target.url,
              },
              {
                accountId: admin.id,
                locale: accountMailLocale(admin.lang),
                ownerOrganizationId: sub.organizationId,
                ownerRevision: claimed.revision,
              }
            )
          )
          .catch(() =>
            log.error('Failed to send expiring email', { subId: sub.id })
          );
      }

      log.info('Claimed expiring reminder', {
        subId: sub.id,
        orgId: sub.organizationId,
        daysLeft,
      });
      if (remaining === 0) return;
    }
    if (expiring.length < pageSize) return;
  }
}

/**
 * Check for expired subscriptions and mark as past_due.
 * Only for non-Stripe providers (Stripe handles this via webhooks).
 */
export async function checkExpiredSubscriptions(): Promise<void> {
  const now = new Date();

  const expired = await db
    .select({
      id: saasSubscriptions.id,
      organizationId: saasSubscriptions.organizationId,
      planId: saasSubscriptions.planId,
      providerId: saasSubscriptions.providerId,
    })
    .from(saasSubscriptions)
    .where(
      and(
        ne(saasSubscriptions.providerId, 'local-test'),
        notRenewing(),
        eq(saasSubscriptions.status, 'active'),
        ne(saasSubscriptions.providerId, 'stripe'),
        graceOver(now),
        lte(saasSubscriptions.currentPeriodEnd, now)
      )
    )
    .limit(200);

  for (const sub of expired) {
    // Stripe handles its own expiration via webhooks
    if (sub.providerId === 'stripe') continue;

    const [changed] = await db
      .update(saasSubscriptions)
      .set({ status: 'past_due', updatedAt: new Date() })
      .where(
        and(
          eq(saasSubscriptions.id, sub.id),
          eq(saasSubscriptions.organizationId, sub.organizationId),
          eq(saasSubscriptions.providerId, sub.providerId),
          eq(saasSubscriptions.planId, sub.planId),
          ne(saasSubscriptions.providerId, 'local-test'),
          notRenewing(),
          eq(saasSubscriptions.status, 'active'),
          graceOver(now),
          lte(saasSubscriptions.currentPeriodEnd, now),
          ne(saasSubscriptions.providerId, 'stripe')
        )
      )
      .returning({ id: saasSubscriptions.id, revision: billingRevision() });
    if (!changed) continue;

    const plan = getSubscriptionsDeps().getPlan(sub.planId);

    getSubscriptionsDeps().sendOrgNotification(sub.organizationId, {
      title: 'Subscription expired',
      body: `Your ${plan?.name ?? sub.planId} plan has expired. Check billing for your current access and renewal options.`,
      actionUrl: billingPath,
    });

    // Send expired email to billing owners
    const admins = await db
      .select({
        id: user.id,
        email: user.email,
        lang: user.lang,
        role: member.role,
      })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(billingOwner(sub.organizationId))
      .limit(10);

    const target = billingTarget();
    for (const admin of admins) {
      if (admin.role !== 'owner') continue;
      if (!target) break;
      target
        .enqueue(() =>
          getSubscriptionsDeps().enqueueTemplateEmail(
            admin.email,
            'subscription-expired',
            {
              planName: plan?.name ?? sub.planId,
              billingUrl: target.url,
            },
            {
              accountId: admin.id,
              locale: accountMailLocale(admin.lang),
              ownerOrganizationId: sub.organizationId,
              ownerRevision: changed.revision,
            }
          )
        )
        .catch(() =>
          log.error('Failed to send expired email', { subId: sub.id })
        );
    }

    logAudit({
      db,
      userId: 'system',
      action: 'dunning.expired',
      entityType: 'subscription',
      entityId: sub.id,
      metadata: { orgId: sub.organizationId },
    });

    log.info('Marked subscription as past_due', {
      subId: sub.id,
      orgId: sub.organizationId,
    });
  }
}

/**
 * Check for subscriptions with expired grace periods and mark as past_due.
 * Grace periods are set when a payment fails (e.g. Stripe invoice.payment_failed).
 */
export async function checkGracePeriods(): Promise<void> {
  const now = new Date();

  const expired = await db
    .select({
      id: saasSubscriptions.id,
      organizationId: saasSubscriptions.organizationId,
      planId: saasSubscriptions.planId,
    })
    .from(saasSubscriptions)
    .where(
      and(
        ne(saasSubscriptions.providerId, 'local-test'),
        notRenewing(),
        eq(saasSubscriptions.status, 'active'),
        paidTimeOver(now),
        lte(saasSubscriptions.gracePeriodEndsAt, now)
      )
    )
    .limit(200);

  for (const sub of expired) {
    const [changed] = await db
      .update(saasSubscriptions)
      .set({
        status: 'past_due',
        gracePeriodEndsAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(saasSubscriptions.id, sub.id),
          eq(saasSubscriptions.organizationId, sub.organizationId),
          ne(saasSubscriptions.providerId, 'local-test'),
          notRenewing(),
          eq(saasSubscriptions.status, 'active'),
          paidTimeOver(now),
          lte(saasSubscriptions.gracePeriodEndsAt, now)
        )
      )
      .returning({ id: saasSubscriptions.id });
    if (!changed) continue;

    const plan = getSubscriptionsDeps().getPlan(sub.planId);

    getSubscriptionsDeps().sendOrgNotification(sub.organizationId, {
      title: 'Payment overdue',
      body: `Your ${plan?.name ?? sub.planId} plan grace period has ended. Check billing for your current access and payment options.`,
      actionUrl: billingPath,
    });

    logAudit({
      db,
      userId: 'system',
      action: 'dunning.grace_expired',
      entityType: 'subscription',
      entityId: sub.id,
      metadata: { orgId: sub.organizationId },
    });

    log.info('Grace period expired, marked past_due', {
      subId: sub.id,
      orgId: sub.organizationId,
    });
  }
}

/**
 * Check for long-overdue subscriptions (past_due > 30 days) and cancel them.
 * Downgrades to free plan. Only for non-Stripe providers (Stripe handles its own lifecycle).
 */
export async function checkLongOverdueSubscriptions(): Promise<void> {
  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  const overdue = await db
    .select({
      id: saasSubscriptions.id,
      organizationId: saasSubscriptions.organizationId,
      planId: saasSubscriptions.planId,
      providerId: saasSubscriptions.providerId,
    })
    .from(saasSubscriptions)
    .where(
      and(
        ne(saasSubscriptions.providerId, 'local-test'),
        notRenewing(),
        eq(saasSubscriptions.status, 'past_due'),
        ne(saasSubscriptions.providerId, 'stripe'),
        paidTimeOver(now),
        graceOver(now),
        lte(saasSubscriptions.updatedAt, thirtyDaysAgo)
      )
    )
    .limit(200);

  for (const sub of overdue) {
    // Stripe handles its own cancellation lifecycle
    if (sub.providerId === 'stripe') continue;

    const [changed] = await db
      .update(saasSubscriptions)
      .set({ status: 'canceled', planId: 'free', updatedAt: new Date() })
      .where(
        and(
          eq(saasSubscriptions.id, sub.id),
          eq(saasSubscriptions.organizationId, sub.organizationId),
          eq(saasSubscriptions.providerId, sub.providerId),
          eq(saasSubscriptions.planId, sub.planId),
          ne(saasSubscriptions.providerId, 'local-test'),
          notRenewing(),
          eq(saasSubscriptions.status, 'past_due'),
          paidTimeOver(now),
          graceOver(now),
          lte(saasSubscriptions.updatedAt, thirtyDaysAgo),
          ne(saasSubscriptions.providerId, 'stripe')
        )
      )
      .returning({ id: saasSubscriptions.id, revision: billingRevision() });
    if (!changed) continue;

    const plan = getSubscriptionsDeps().getPlan(sub.planId);

    getSubscriptionsDeps().sendOrgNotification(sub.organizationId, {
      title: 'Subscription canceled',
      body: `Your ${plan?.name ?? sub.planId} plan has been canceled due to non-payment. Check billing for your current access.`,
      actionUrl: billingPath,
    });

    // Send cancellation email to billing owners
    const admins = await db
      .select({
        id: user.id,
        email: user.email,
        lang: user.lang,
        role: member.role,
      })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(billingOwner(sub.organizationId))
      .limit(10);

    const target = billingTarget();
    for (const admin of admins) {
      if (admin.role !== 'owner') continue;
      if (!target) break;
      target
        .enqueue(() =>
          getSubscriptionsDeps().enqueueTemplateEmail(
            admin.email,
            'subscription-canceled',
            {
              planName: plan?.name ?? sub.planId,
              billingUrl: target.url,
            },
            {
              accountId: admin.id,
              locale: accountMailLocale(admin.lang),
              ownerOrganizationId: sub.organizationId,
              ownerRevision: changed.revision,
            }
          )
        )
        .catch(() =>
          log.error('Failed to send cancellation email', { subId: sub.id })
        );
    }

    logAudit({
      db,
      userId: 'system',
      action: 'dunning.canceled',
      entityType: 'subscription',
      entityId: sub.id,
      metadata: { orgId: sub.organizationId, previousPlan: sub.planId },
    });

    log.info('Canceled long-overdue subscription', {
      subId: sub.id,
      orgId: sub.organizationId,
    });
  }
}

/**
 * Reconcile stale pending payment transactions by checking with providers.
 * Delegates to core-payments transaction service via DI.
 */
async function runReconciliation(): Promise<void> {
  const deps = getSubscriptionsDeps();
  if (deps.runReconciliation) {
    await deps.runReconciliation();
  }
}

/**
 * Run all dunning checks. Called by the scheduled job.
 */
export async function runDunningChecks(): Promise<void> {
  log.info('Running dunning checks');
  try {
    // Reconcile stale transactions first — recovered payments affect dunning
    await runReconciliation();
    await runAppRenewals();
    await checkExpiringSubscriptions();
    await checkExpiredSubscriptions();
    await checkGracePeriods();
    await checkLongOverdueSubscriptions();
    log.info('Dunning checks complete');
  } catch (err) {
    log.error('Dunning check failed', { error: String(err) });
  }
}
