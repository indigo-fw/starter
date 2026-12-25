import { saasSubscriptionPaymentGrants as grants } from '../schema/subscriptions';
import { APP_RENEWED_PROVIDERS } from './app-renewed';
import { billingPage } from './billing-history';
import {
  checkoutOwner,
  localDecisionsEnabled,
  renewalDigest,
} from './membership-decisions';
import { assertPaymentGrantLedger } from './payment-grant-evidence';
import { billingIntervalMonths, isBillingInterval } from './plan-interval';
import { addMonthsClamped } from './token-grants';
import { type HistoryContext, readFinancialHistory } from './wallet-history';
import { TRPCError } from '@trpc/server';
import { eq, sql } from 'drizzle-orm';
import type { z } from 'zod';

import type { DrizzleDBOrTx } from '@/server/db';

type Entry = {
  id: string;
  action: 'cancel' | 'resume' | 'change' | 'bonus' | 'discount' | 'settled';
  sub: string;
  plan: string;
  quote: string;
  created: string;
  end_date: string;
  interval: string;
  currency: string;
  previous: string | null;
  due: number | null;
  start_date: string | null;
  retry: string | null;
  attempts: number;
};

function hold(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Membership history needs review',
  });
}

// The settlement row stores the next regular price. Only the prior quote, stored
// event fields and matching grant establish what the test renewal actually cost.
async function payment(
  tx: DrizzleDBOrTx,
  scope: { organizationId: string; userId: string },
  row: Entry
) {
  const [grant] = await tx
    .select()
    .from(grants)
    .where(eq(grants.id, row.id))
    .limit(1);
  if (
    !grant ||
    !row.previous ||
    grant.providerId !== 'local-test' ||
    grant.subscriptionId !== row.sub ||
    grant.organizationId !== scope.organizationId ||
    grant.planId !== row.plan ||
    grant.currency !== row.currency ||
    grant.amountCents !== row.due ||
    grant.interval !== row.interval ||
    grant.periodStart.toISOString() !== row.start_date ||
    grant.periodEnd.toISOString() !== row.end_date ||
    !isBillingInterval(row.interval) ||
    grant.paidAt < grant.periodStart ||
    grant.paidAt >= grant.periodEnd ||
    !/^local-renewal:[a-f0-9-]{36}$/.test(grant.paymentReference)
  )
    hold();
  const end = addMonthsClamped(
    grant.periodStart,
    billingIntervalMonths(row.interval)
  );
  end.setUTCMilliseconds(grant.periodStart.getUTCMilliseconds());
  if (
    end.getTime() !== grant.periodEnd.getTime() ||
    renewalDigest(scope, {
      subscriptionId: row.sub,
      decisionId: row.previous,
      amountCents: grant.amountCents,
      currency: grant.currency,
      paidAt: grant.paidAt,
      reference: grant.paymentReference.slice('local-renewal:'.length),
      previousAttemptId: row.retry ?? undefined,
    }) !== row.quote
  )
    hold();
  await assertPaymentGrantLedger(tx, grant);
  return { amountCents: grant.amountCents, currency: grant.currency };
}

export async function membershipHistory(
  ctx: HistoryContext,
  raw: z.infer<typeof billingPage>
) {
  if (!localDecisionsEnabled()) throw new TRPCError({ code: 'FORBIDDEN' });
  const input = billingPage.parse(raw);
  return readFinancialHistory(
    ctx,
    input.account,
    async (tx, organizationId, userId) => {
      const scope = { organizationId, userId };
      const [sole] =
        await tx.execute(sql`SELECT m.id FROM public.member m JOIN public."user" u ON u.id=m.user_id
   WHERE m.user_id=${userId} AND m.organization_id=${organizationId} AND m.role='owner'
   AND u.is_anonymous=false
   AND NOT EXISTS (SELECT 1 FROM public.member other WHERE other.id<>m.id AND (other.user_id=m.user_id OR other.organization_id=m.organization_id)) LIMIT 1`);
      if (!sole) throw new TRPCError({ code: 'FORBIDDEN' });
      const owned = sql`d.user_id=${userId} AND d.organization_id=${organizationId} AND s.organization_id=d.organization_id AND s.provider_id IN (${sql.join(
        ['local-test', ...APP_RENEWED_PROVIDERS].map((id) => sql`${id}`),
        sql`,`
      )})`;
      const [anchor] = input.before
        ? await tx.execute<{ stamp: string }>(
            sql`SELECT d.created_at::text AS stamp FROM public.saas_membership_decisions d JOIN public.saas_subscriptions s ON s.id=d.subscription_id WHERE ${owned} AND d.id=${input.before} LIMIT 1`
          )
        : [];
      if (input.before && !anchor) throw new TRPCError({ code: 'FORBIDDEN' });
      const rows =
        await tx.execute<Entry>(sql`SELECT d.id,d.action,d.subscription_id AS sub,d.quote,s.plan_id AS plan,d.currency,
    to_char(d.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created,
    to_char(d.period_end,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS end_date,d.next_interval AS interval,
    p.id AS previous,p.next_amount AS due,to_char(p.period_end,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS start_date,
    (SELECT a.id::text FROM public.saas_local_renewal_attempts a WHERE a.decision_id=p.id ORDER BY a.recorded_at DESC LIMIT 1) AS retry,
    (SELECT count(*)::int FROM public.saas_local_renewal_attempts a WHERE a.decision_id=d.id AND a.reason<>'outage') AS attempts
    FROM public.saas_membership_decisions d JOIN public.saas_subscriptions s ON s.id=d.subscription_id
    LEFT JOIN public.saas_membership_decisions p ON p.subscription_id=d.subscription_id AND p.sequence_no=d.sequence_no-1 AND p.user_id=d.user_id AND p.organization_id=d.organization_id AND p.currency=d.currency AND p.next_interval=d.next_interval AND p.action<>'cancel'
    WHERE ${owned} ${anchor ? sql`AND (d.created_at,d.id)<(${anchor.stamp}::timestamptz,${input.before})` : sql``}
    ORDER BY d.created_at DESC,d.id DESC LIMIT 7`);
      const checked = new Map<string, string>();
      const items = [];
      for (const row of rows.slice(0, 6)) {
        if (!checked.has(row.sub))
          checked.set(
            row.sub,
            (await checkoutOwner(tx, scope, row.sub)).currency
          );
        if (
          row.currency !== checked.get(row.sub) ||
          !isBillingInterval(row.interval)
        )
          hold();
        items.push({
          id: row.id,
          action: row.action,
          interval: row.interval,
          createdAt: row.created,
          periodEnd: row.end_date,
          failedAttempts: row.attempts,
          receipt:
            row.action === 'settled' ? await payment(tx, scope, row) : null,
        });
      }
      if (!localDecisionsEnabled()) hold();
      return {
        items,
        next: rows.length > 6 ? (items.at(-1)?.id ?? null) : null,
      };
    }
  );
}
