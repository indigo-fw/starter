import { hostedDestination } from './checkout-provider';
import { billingSubscriptionOrder } from './subscription-access';
import { and, eq, sql } from 'drizzle-orm';

import { saasSubscriptions } from '@/core-subscriptions/schema/subscriptions';
import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { accountMailLocale } from '@/core/lib/email/account-locale';
import { isValidTimezone, localDaysUntil } from '@/core/lib/infra/datetime';
import { getScope, withScopeAsync } from '@/core/lib/infra/scope';
import { siteById, sitesEnabled } from '@/core/lib/site/registry';
import { getServerAppUrl } from '@/lib/app-url-runtime';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member } from '@/server/db/schema/organization';

export function billingMailDate(
  end: Date,
  lang: unknown,
  timezone: string | null | undefined
) {
  return new Intl.DateTimeFormat(accountMailLocale(lang), {
    timeZone: timezone && isValidTimezone(timezone) ? timezone : 'UTC',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'shortOffset',
  }).format(end);
}

// Cron has no request host. A deployment with shared subscriptions must
// name its billing site. Do not infer it from registry order or customer visits.
function billingMailSite() {
  const id = process.env.INDIGO_BILLING_SITE_ID;
  if (!sitesEnabled()) return id || getScope() !== null ? undefined : null;
  const site = id ? siteById(id) : undefined;
  if (!site || (getScope() !== null && getScope() !== site.id))
    return undefined;
  return site;
}

export function billingMailTarget(path: '/pricing' | '/account/billing') {
  const site = billingMailSite();
  if (site === undefined) return null;
  const origin = hostedDestination(site?.origin ?? getServerAppUrl());
  if (!origin) return null;
  return {
    url: new URL(path, origin).href,
    enqueue: (send: () => Promise<void>) =>
      withScopeAsync(site?.id ?? null, send),
  };
}

/** Applies to direct billing mail only. In-app membership notices have a separate audience. */
export function billingOwner(orgId: string) {
  return and(
    eq(member.organizationId, orgId),
    eq(member.role, 'owner'),
    eq(user.emailVerified, true),
    eq(user.banned, false),
    sql`${user.isAnonymous} is not true`,
    userWritableCondition(sql`${user.id}`)
  );
}

// Only lifecycle fields belong in the fingerprint. Token grant bookkeeping
// must not suppress a valid reminder. PostgreSQL retains sub-millisecond terms.
export function billingRevision() {
  const s = saasSubscriptions;
  return sql<string>`encode(sha256(convert_to(jsonb_build_array(
 ${s.organizationId},${s.id},${s.providerId},${s.planId},${s.status},${s.cancelAtPeriodEnd},
 ${s.currentPeriodStart},${s.currentPeriodEnd},${s.gracePeriodEndsAt},${s.trialEnd},
 ${s.providerSubscriptionId}
 )::text,'UTF8')),'hex')`;
}

export async function billingNoticeCurrent(
  org: string,
  template: string,
  revision: string,
  vars: Readonly<Record<string, string>>,
  now = new Date()
) {
  const site = billingMailSite();
  if (site === undefined || (site && getScope() !== site.id)) return false;
  const s = saasSubscriptions;
  const [current] = await db
    .select({
      revision: billingRevision(),
      status: s.status,
      provider: s.providerId,
      end: s.currentPeriodEnd,
      trial: s.trialEnd,
      grace: s.gracePeriodEndsAt,
      cancel: s.cancelAtPeriodEnd,
    })
    .from(s)
    .where(eq(s.organizationId, org))
    .orderBy(...billingSubscriptionOrder(now))
    .limit(1);
  if (
    !current ||
    current.revision !== revision ||
    current.provider === 'local-test'
  )
    return false;
  const { status, provider, end, trial, grace, cancel } = current;
  if (template === 'trial-ending') {
    const days = Number(vars.daysLeft);
    return (
      provider === 'trial' &&
      status === 'trialing' &&
      !!trial &&
      (!end || end >= trial) &&
      (days === 1 || days === 3) &&
      Math.abs((trial.getTime() - now.getTime()) / 86400000 - days) < 0.5
    );
  }
  if (template === 'subscription-expiring') {
    if (
      status !== 'active' ||
      !end ||
      end <= now ||
      (provider === 'stripe' && !cancel)
    )
      return false;
    return (
      String(localDaysUntil(vars.reminderTimezone || null, end, now)) ===
      vars.daysLeft
    );
  }
  // Sent again only while they still tell the truth.
  if (template === 'renewal-failed')
    return status === 'past_due' && !cancel && !!grace && grace > now;
  if (template === 'renewal-suspended') return status === 'unpaid';
  if (template === 'renewal-card-needed')
    return ['active', 'past_due'].includes(status) && !cancel;
  if (provider === 'stripe' || (end && end > now) || (grace && grace > now))
    return false;
  if (template === 'subscription-expired')
    return status === 'past_due' && !!end;
  return template === 'subscription-canceled' && status === 'canceled';
}
