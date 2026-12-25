import { saasTickets } from '../schema/support-tickets';
import { eligibleSupportStaff } from './staff-assignment';
import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { isImpersonation } from '@/core/lib/auth/guest-history';
import { isSessionInvalidated } from '@/core/lib/auth/session-invalidation';
import { getScope } from '@/core/lib/infra/scope';
import { sitesEnabled } from '@/core/lib/site/registry';
import type { DbClient, DrizzleDB } from '@/server/db';
import { session, user } from '@/server/db/schema/auth';

export type SupportBrowser = {
  headers: Headers;
  session: { user: { id: string }; session?: { id: string } | null };
};
export const followUpChange = z
  .object({
    ticketId: z.string().uuid(),
    expected: z.string().uuid().nullable(),
  })
  .strict();

export function followUpRevision() {
  return sql<
    string | null
  >`(SELECT f.revision::text FROM public.saas_support_follow_ups f WHERE f.ticket_id=${saasTickets.id})`;
}

export async function canReadFollowUps(
  db: DbClient,
  ctx: SupportBrowser,
  lock = false
) {
  if (getScope() || sitesEnabled()) return false;
  const [installed] = await db.execute<{ ready: boolean }>(
    sql`SELECT to_regclass('public.saas_support_follow_ups') IS NOT NULL ready`
  );
  if (!installed?.ready) return false;
  return activeSupportBrowser(db, ctx, lock);
}

// Use the request's own database for ordinary tickets, including scoped installs.
export async function activeSupportBrowser(
  db: DbClient,
  ctx: SupportBrowser,
  lock = false
) {
  const sid = ctx.session.session?.id;
  if (
    !sid ||
    !ctx.headers ||
    ctx.headers.has('authorization') ||
    ctx.headers.has('x-api-key') ||
    isImpersonation(ctx.session.session)
  )
    return false;
  const uid = ctx.session.user.id;
  const read = db
    .select({ createdAt: session.createdAt })
    .from(session)
    .innerJoin(user, eq(user.id, session.userId))
    .where(
      and(
        eq(user.id, uid),
        eq(session.id, sid),
        sql`${session.expiresAt}>clock_timestamp() AT TIME ZONE 'UTC'`,
        eligibleSupportStaff()
      )
    )
    .limit(1);
  const [active] = await (lock ? read.for('share') : read);
  return !!active && !isSessionInvalidated(uid, active.createdAt);
}

// Only the ticket ID and a fresh revision persist. There is no staff profile to leak into exports.
export async function setFollowUp(
  db: DrizzleDB,
  ctx: SupportBrowser,
  change: z.infer<typeof followUpChange>
) {
  const { ticketId, expected } = followUpChange.parse(change);
  return db.transaction(async (tx) => {
    if (!(await canReadFollowUps(tx, ctx, true)))
      throw new TRPCError({ code: 'FORBIDDEN' });
    const [ticket] = await tx
      .select({ owner: saasTickets.userId })
      .from(saasTickets)
      .where(eq(saasTickets.id, ticketId))
      .limit(1)
      .for('update');
    if (!ticket || ticket.owner === ctx.session.user.id)
      throw new TRPCError({ code: 'FORBIDDEN' });
    const result =
      expected === null
        ? await tx.execute(
            sql`INSERT INTO public.saas_support_follow_ups(ticket_id,revision) VALUES (${ticketId},${crypto.randomUUID()}::uuid) ON CONFLICT(ticket_id) DO NOTHING RETURNING ticket_id`
          )
        : await tx.execute(
            sql`DELETE FROM public.saas_support_follow_ups WHERE ticket_id=${ticketId} AND revision=${expected}::uuid RETURNING ticket_id`
          );
    if (result.length !== 1)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Refresh the ticket list to see the current follow-up.',
      });
    return { starred: expected === null };
  });
}
