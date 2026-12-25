import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import { isSessionInvalidated } from '@/core/lib/auth/session-invalidation';
import { getScope } from '@/core/lib/infra/scope';
import { sitesEnabled } from '@/core/lib/site/registry';
import { Policy } from '@/core/policy';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { cmsAuditLog } from '@/server/db/schema/audit';
import { session, user } from '@/server/db/schema/auth';

type Context = {
  db: DrizzleDB;
  headers: Headers;
  session: {
    user: { id: string; role?: string | null };
    session?: { id: string } | null;
  };
};
const environment = z.enum(['live', 'test']);
export const inboxInput = z.strictObject({
  browserId: z.string().min(1).max(128),
  environment,
  acknowledged: z.boolean(),
  after: z.string().uuid().optional(),
  charge: z
    .string()
    .max(255)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
});
export const decisionInput = z.strictObject({
  id: z.string().uuid(),
  browserId: z.string().min(1).max(128),
  environment,
  revision: z.number().int().min(0).max(2147483646),
  acknowledged: z.boolean(),
});
function deny(): never {
  throw new TRPCError({ code: 'FORBIDDEN' });
}
export async function authorizeBillingReview(
  tx: DrizzleDBOrTx,
  ctx: Context,
  displayedBrowser?: string
) {
  const actor = ctx.session.user,
    browser = ctx.session.session;
  if (
    !browser?.id ||
    (displayedBrowser !== undefined && browser.id !== displayedBrowser) ||
    isImpersonation(browser) ||
    !actor.role ||
    !Policy.for(actor.role).can('section.billing') ||
    !ctx.headers ||
    ctx.headers.has('authorization') ||
    ctx.headers.has('x-api-key') ||
    sitesEnabled() ||
    getScope()
  )
    deny();
  const [active] = await tx
    .select({ createdAt: session.createdAt })
    .from(session)
    .innerJoin(user, eq(session.userId, user.id))
    .where(
      and(
        eq(session.id, browser.id),
        eq(user.id, actor.id),
        eq(user.role, actor.role),
        eq(user.banned, false),
        eq(user.isAnonymous, false),
        userWritableCondition(actor.id),
        sql`${session.expiresAt}>clock_timestamp() AT TIME ZONE 'UTC'`
      )
    )
    .limit(1)
    .for('share');
  if (!active || isSessionInvalidated(actor.id, active.createdAt)) deny();
  return browser.id;
}
type Row = {
  id: string;
  revision: number;
  provider: string;
  account: string;
  event: string;
  charge: string;
  payment: string | null;
  dispute: string | null;
  status: string | null;
  kind: string;
  amount: number;
  original: number | null;
  currency: string;
  occurred: string;
  acknowledged: string | null;
};
export async function paymentInbox(
  ctx: Context,
  raw: z.input<typeof inboxInput>
) {
  const input = inboxInput.parse(raw);
  return ctx.db.transaction(async (tx) => {
    const browserId = await authorizeBillingReview(tx, ctx, input.browserId);
    const after = input.after
      ? sql`AND (received_at,id)<(SELECT received_at,id FROM public.saas_payment_reviews WHERE id=${input.after}::uuid AND environment=${input.environment} LIMIT 1)`
      : sql``;
    const rows =
      await tx.execute<Row>(sql`SELECT id,revision,provider_id AS provider,account_scope AS account,provider_event_id AS event,charge_id AS charge,
 payment_reference AS payment,dispute_id AS dispute,dispute_status AS status,event_type AS kind,amount_minor AS amount,original_minor AS original,currency,
 to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS') AS occurred,
 to_char(acknowledged_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS') AS acknowledged
 FROM public.saas_payment_reviews WHERE environment=${input.environment} AND (acknowledged_at IS NULL)=${!input.acknowledged}
 ${input.charge ? sql`AND charge_id=${input.charge}` : sql``} ${after}
 ORDER BY received_at DESC,id DESC LIMIT 21`);
    await authorizeBillingReview(tx, ctx, browserId);
    return {
      browserId,
      items: rows.slice(0, 20),
      next: rows.length > 20 ? rows[19]?.id : undefined,
    };
  });
}
export async function reviewPaymentNotice(
  ctx: Context,
  raw: z.input<typeof decisionInput>
) {
  const input = decisionInput.parse(raw);
  return ctx.db.transaction(async (tx) => {
    await authorizeBillingReview(tx, ctx, input.browserId);
    const [row] = await tx.execute<{
      id: string;
    }>(sql`UPDATE public.saas_payment_reviews
 SET revision=revision+1,acknowledged_at=CASE WHEN ${input.acknowledged} THEN clock_timestamp() ELSE NULL END
 WHERE id=${input.id}::uuid AND revision=${input.revision} AND environment=${input.environment} AND (acknowledged_at IS NULL)=${input.acknowledged}
 RETURNING id`);
    if (!row)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Payment review changed',
      });
    await authorizeBillingReview(tx, ctx, input.browserId);
    await tx.insert(cmsAuditLog).values({
      userId: ctx.session.user.id,
      action: input.acknowledged
        ? 'billing.notice.reviewed'
        : 'billing.notice.reopened',
      entityType: 'payment_review',
      entityId: row.id,
      metadata: {
        revision: input.revision + 1,
        environment: input.environment,
      },
    });
    return { id: row.id };
  });
}
