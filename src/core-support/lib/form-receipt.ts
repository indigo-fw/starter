import { readTopic } from './ticket-topics';
import type { TicketTopic } from './topic-contract';
import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import { isSessionInvalidated } from '@/core/lib/auth/session-invalidation';
import { uuidV5 } from '@/core/lib/identity/legacy-uuid';
import type { DrizzleDBOrTx } from '@/server/db';
import { session, user } from '@/server/db/schema/auth';

type Request = {
  userId: string;
  organizationId: string;
  siteId: string | null;
  requestId: string;
  subject: string;
  body: string;
  priority: string;
  topic?: TicketTopic;
  fileId?: string;
};

// An operation UUID identifies the attempt only. Never accept its holder as the owner.
type Identity = Pick<Request, 'userId' | 'organizationId' | 'siteId'>;
type Browser = {
  headers: Headers;
  activeOrganizationId?: string | null;
  session: { user: { id: string }; session?: { id: string } | null };
  site?: { id: string } | null;
};
// Lock the user before the session, matching the account settings lock order.
export async function lockAppealStatus(tx: DrizzleDBOrTx, owner: string) {
  const [account] = await tx
    .select({ banned: user.banned })
    .from(user)
    .where(eq(user.id, owner))
    .limit(1)
    .for('share');
  if (!account) throw new TRPCError({ code: 'FORBIDDEN' });
  return account.banned === true;
}

export async function verifyFormBrowser(
  tx: DrizzleDBOrTx,
  ctx: Browser,
  organizationId: string,
  expected?: string
) {
  const { current, userId, selected } = await verifySupportBrowser(tx, ctx);
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        'support-form',
        ctx.site?.id ?? null,
        userId,
        current.id,
        selected,
        organizationId,
      ])
    )
    .digest('hex');
  if (expected !== undefined && key !== expected)
    throw new TRPCError({ code: 'FORBIDDEN' });
  return key;
}
export async function verifySupportBrowser(tx: DrizzleDBOrTx, ctx: Browser) {
  const current = ctx.session.session;
  const userId = ctx.session.user.id;
  const selected = ctx.activeOrganizationId ?? null;
  if (
    !current?.id ||
    !ctx.headers ||
    ctx.headers.has('authorization') ||
    ctx.headers.has('x-api-key') ||
    isImpersonation(current)
  )
    throw new TRPCError({ code: 'FORBIDDEN' });
  // Appeals remain available to banned members. Only the original browser can resume one.
  const [row] = await tx
    .select({
      createdAt: session.createdAt,
      active: session.activeOrganizationId,
    })
    .from(session)
    .where(
      and(
        eq(session.id, current.id),
        eq(session.userId, userId),
        sql`${session.expiresAt}>clock_timestamp() AT TIME ZONE 'UTC'`,
        userWritableCondition(userId)
      )
    )
    .limit(1)
    .for('share');
  if (
    !row ||
    row.active !== selected ||
    isSessionInvalidated(userId, row.createdAt)
  )
    throw new TRPCError({ code: 'FORBIDDEN' });
  return { current, userId, selected };
}
async function lockAttempt(
  tx: DrizzleDBOrTx,
  r: Pick<Request, 'requestId' | 'siteId'>
) {
  const id = uuidV5(
    'df5234ff-568c-4bdc-841e-8772d7fe08c7',
    'support-form-v1/' + r.requestId.toLowerCase()
  );
  const messageId = uuidV5(id, JSON.stringify(['initial', r.siteId]));
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${'support-create:' + id},0))`
  );
  return { id, messageId };
}
export async function findFormReceipt(
  tx: DrizzleDBOrTx,
  r: Identity & { requestId: string }
) {
  const { id, messageId } = await lockAttempt(tx, r);
  const [ticket] = await tx.execute<{ id: string }>(sql`
  SELECT t.id FROM public.saas_tickets t JOIN public.saas_ticket_messages m ON m.ticket_id=t.id
  WHERE t.id=${id} AND t.source='form' AND t.user_id=${r.userId} AND t.organization_id=${r.organizationId}
  AND m.id=${messageId} AND m.user_id=t.user_id AND NOT m.is_staff LIMIT 1 FOR SHARE`);
  return ticket?.id ?? null;
}
export async function lockFormReceipt(tx: DrizzleDBOrTx, r: Request) {
  const { id, messageId } = await lockAttempt(tx, r);
  const [existing] = await tx.execute<{ matches: boolean }>(sql`
 SELECT t.source='form' AND t.user_id=${r.userId} AND t.organization_id=${r.organizationId}
 AND t.subject=${r.subject} AND t.priority=${r.priority}
 AND EXISTS(SELECT 1 FROM public.saas_ticket_messages m WHERE m.ticket_id=t.id AND m.id=${messageId}
 AND NOT m.is_staff AND m.user_id=t.user_id AND m.body=${r.body}
 AND ${r.fileId ? sql`m.attachments=jsonb_build_object('supportFile',${r.fileId}::text)` : sql`m.attachments IS NULL`})
 AS matches FROM public.saas_tickets t WHERE t.id=${id} LIMIT 1 FOR SHARE`);
  if (
    existing &&
    (existing.matches !== true ||
      (await readTopic(tx, id)) !== (r.topic ?? null))
  )
    throw new TRPCError({ code: 'CONFLICT' });
  return { id, messageId, replay: !!existing };
}
