/**
 * Reverse trial — give every new signup a no-card, full-tier trial.
 *
 * `PlanDefinition.trialDays` only does a *Stripe-checkout* trial (card up
 * front, starts when they subscribe). The reverse trial is the conversion
 * pattern: on signup, the user gets full top-tier access for N days with no
 * card; when it lapses without converting, they drop to Free. Implemented as
 * a `saas_subscriptions` row with `providerId='trial'`, `status='trialing'`,
 * `trialEnd = now + N days`, `planId = <top tier>` — so the existing plan
 * resolver picks it up (as long as it treats `'trialing'` as active, which
 * it should).
 *
 * Opt-in. Wire it in your project:
 *
 *   // src/config/deps/subscriptions-deps.ts (already in core-subscriptions' serverInit)
 *   import { setReverseTrialConfig } from '@/core-subscriptions/lib/reverse-trial';
 *   import { registerHook } from '@/core/lib/module/module-hooks';
 *   import { grantReverseTrialOnSignup } from '@/core-subscriptions/lib/reverse-trial';
 *
 *   setReverseTrialConfig({ plan: 'pro', days: 14 });
 *   registerHook('user.created', (_, orgId) => grantReverseTrialOnSignup(orgId));
 *
 *   // server.ts — alongside the dunning cron
 *   registerCronJob({ name: 'reverse-trial-expiry', pattern: '0 2 * * *', handler: async () => {
 *     const { expireDueReverseTrials } = await import('./src/core-subscriptions/lib/reverse-trial');
 *     await expireDueReverseTrials();
 *   }});
 *   registerCronJob({ name: 'reverse-trial-warnings', pattern: '0 3 * * *', handler: async () => {
 *     const { sendReverseTrialWarnings } = await import('./src/core-subscriptions/lib/reverse-trial');
 *     await sendReverseTrialWarnings();   // requires a `trial-ending` email template + user prefs for idempotency
 *   }});
 *
 * If `setReverseTrialConfig` is never called, all of these are no-ops, so
 * existing behavior is unchanged.
 */
import {
  billingMailDate,
  billingMailTarget,
  billingOwner,
  billingRevision,
} from './billing-email';
import { lockSubscriptionAccount } from './lock-subscription-account';
import { getEntitlementSubscription } from './subscription-access';
import { and, eq, lt, sql } from 'drizzle-orm';

import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import { saasSubscriptions } from '@/core-subscriptions/schema/subscriptions';
import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import { enqueueTemplateEmail } from '@/core/lib/email';
import { accountMailLocale } from '@/core/lib/email/account-locale';
import { createLogger } from '@/core/lib/infra/logger';
import { getUserPrefs, patchUserPrefs } from '@/core/lib/preferences';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member } from '@/server/db/schema/organization';

const log = createLogger('reverse-trial');

const TRIAL_PROVIDER = 'trial';

interface ReverseTrialConfig {
  /** Plan id to grant during the trial (e.g. 'pro'). Must match a PlanDefinition. */
  plan: string;
  /** Trial length in days. */
  days: number;
}

let config: ReverseTrialConfig | null = null;

export function setReverseTrialConfig(cfg: ReverseTrialConfig): void {
  config = cfg;
}

/** Reset reverse-trial config to unconfigured. Primary use is in tests. */
export function clearReverseTrialConfig(): void {
  config = null;
}

export function getReverseTrialConfig(): ReverseTrialConfig | null {
  return config;
}

/**
 * Grant the reverse trial to a freshly-created org. No-op if reverse trial
 * isn't configured, the org already has any active/trialing subscription, or
 * `orgId` is null (org creation failed upstream).
 */
export async function grantReverseTrialOnSignup(
  orgId: string | null
): Promise<void> {
  if (!config || !orgId) return;
  const trial = config;
  try {
    const trialEnd = await db.transaction(async (tx) => {
      await lockSubscriptionAccount(tx, orgId);
      const existing = await tx
        .select({ id: saasSubscriptions.id })
        .from(saasSubscriptions)
        .where(
          and(
            eq(saasSubscriptions.organizationId, orgId),
            sql`${saasSubscriptions.status} IN ('active', 'trialing', 'past_due')`
          )
        )
        .limit(1);
      if (existing.length > 0) return;

      const trialEnd = new Date();
      trialEnd.setUTCDate(trialEnd.getUTCDate() + trial.days);
      await tx.insert(saasSubscriptions).values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        providerId: TRIAL_PROVIDER,
        providerCustomerId: `trial:${orgId}`,
        planId: trial.plan,
        status: 'trialing',
        currentPeriodStart: new Date(),
        currentPeriodEnd: trialEnd,
        trialEnd,
      });
      return trialEnd;
    });
    if (trialEnd)
      log.info('reverse trial granted', {
        orgId,
        plan: trial.plan,
        days: trial.days,
        trialEnd,
      });
  } catch (err) {
    log.warn('failed to grant reverse trial', { orgId, error: String(err) });
  }
}

/**
 * Flip every reverse-trial row past its `trialEnd` to `status='canceled'`.
 * Only touches `providerId='trial'` rows — real Stripe subscriptions are
 * untouched. Returns the count expired.
 */
export async function expireDueReverseTrials(): Promise<number> {
  const result = await db
    .update(saasSubscriptions)
    .set({ status: 'canceled', updatedAt: new Date() })
    .where(
      and(
        eq(saasSubscriptions.providerId, TRIAL_PROVIDER),
        eq(saasSubscriptions.status, 'trialing'),
        lt(saasSubscriptions.trialEnd, sql`now()`)
      )
    )
    .returning({ id: saasSubscriptions.id });
  if (result.length > 0) log.info(`expired ${result.length} reverse trials`);
  return result.length;
}

/** Org IDs whose reverse trial ends in roughly `daysLeft` days (1-day window). */
export async function findReverseTrialsEndingIn(
  daysLeft: number
): Promise<{ orgId: string; trialEnd: Date }[]> {
  const lo = daysLeft - 0.5;
  const hi = daysLeft + 0.5;
  const rows = await db
    .select({
      orgId: saasSubscriptions.organizationId,
      trialEnd: saasSubscriptions.trialEnd,
    })
    .from(saasSubscriptions)
    .where(
      and(
        eq(saasSubscriptions.providerId, TRIAL_PROVIDER),
        eq(saasSubscriptions.status, 'trialing'),
        sql`${saasSubscriptions.trialEnd} > now() + (${lo} || ' days')::interval`,
        sql`${saasSubscriptions.trialEnd} < now() + (${hi} || ' days')::interval`
      )
    );
  return rows
    .filter((r): r is { orgId: string; trialEnd: Date } => r.trialEnd !== null)
    .map((r) => ({ orgId: r.orgId, trialEnd: r.trialEnd }));
}

/** Re-read recipient and current entitlement under lock before claiming an email.
 * Never hold a transaction open across a queue or delivery call.
 */
async function claimTrialWarning(
  orgId: string,
  trialEnd: Date,
  daysLeft: number,
  plan: string
) {
  const candidates = await db
    .select({ userId: member.userId })
    .from(member)
    .where(and(eq(member.organizationId, orgId), eq(member.role, 'owner')))
    .limit(2);
  const [candidate] = candidates;
  if (!candidate || candidates.length !== 1) return null;
  return withUserWrite(db, candidate.userId, async (tx) => {
    await lockSubscriptionAccount(tx, orgId);
    const owners = await tx
      .select({ id: member.userId })
      .from(member)
      .where(and(eq(member.organizationId, orgId), eq(member.role, 'owner')))
      .limit(2)
      .for('share');
    if (owners.length !== 1 || owners[0]?.id !== candidate.userId) return null;
    const [owner] = await tx
      .select({
        id: user.id,
        email: user.email,
        name: user.name,
        lang: user.lang,
        timezone: user.timezone,
      })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(and(billingOwner(orgId), eq(member.userId, candidate.userId)))
      .limit(1)
      .for('share');
    if (!owner?.email) return null;
    const now = new Date();
    const current = await getEntitlementSubscription(orgId, now, {
      tx,
      lock: true,
    });
    if (
      !current ||
      current.providerId !== TRIAL_PROVIDER ||
      current.status !== 'trialing' ||
      current.planId !== plan ||
      current.trialEnd?.getTime() !== trialEnd.getTime() ||
      (current.currentPeriodEnd && current.currentPeriodEnd < trialEnd) ||
      Math.abs((trialEnd.getTime() - now.getTime()) / 86400000 - daysLeft) >=
        0.5
    )
      return null;
    const prefix = `reverseTrialWarn${daysLeft}d:`;
    const legacy = prefix + trialEnd.toISOString().slice(0, 10);
    const flag = prefix + current.id + ':' + trialEnd.toISOString();
    const flags = await getUserPrefs(
      candidate.userId,
      { [legacy]: false, [flag]: false },
      tx
    );
    if (flags[legacy] || flags[flag]) return null;
    await patchUserPrefs(candidate.userId, { [flag]: true }, tx);
    const [claimed] = await tx
      .select({ revision: billingRevision() })
      .from(saasSubscriptions)
      .where(eq(saasSubscriptions.id, current.id))
      .limit(1);
    return claimed ? { ...owner, revision: claimed.revision } : null;
  });
}

/** D-3 and D-1 claims suppress duplicate scheduler runs, not proof of delivery. */
export async function sendReverseTrialWarnings(): Promise<void> {
  const trial = config;
  if (!trial) return;
  const target = billingMailTarget('/pricing');
  if (!target) {
    log.warn('Skipped trial warnings without a valid billing site');
    return;
  }
  const planName =
    getSubscriptionsDeps().getPlan(trial.plan)?.name ?? trial.plan;
  for (const daysLeft of [3, 1]) {
    for (const { orgId, trialEnd } of await findReverseTrialsEndingIn(
      daysLeft
    )) {
      try {
        const owner = await claimTrialWarning(
          orgId,
          trialEnd,
          daysLeft,
          trial.plan
        );
        if (!owner) continue;
        await target.enqueue(() =>
          enqueueTemplateEmail(
            owner.email,
            'trial-ending',
            {
              firstName: owner.name?.trim().split(/\s+/)[0] || 'there',
              planName,
              daysLeft: String(daysLeft),
              daysPlural: daysLeft === 1 ? '' : 's',
              pricingUrl: target.url,
              endsAt: billingMailDate(trialEnd, owner.lang, owner.timezone),
              brandColor: '#6d28d9',
            },
            accountMailLocale(owner.lang),
            {
              accountId: owner.id,
              ownerOrganizationId: orgId,
              ownerRevision: owner.revision,
            }
          )
        );
      } catch {
        log.warn('Trial warning claim or delivery needs review', {
          orgId,
          daysLeft,
        });
      }
    }
  }
}
