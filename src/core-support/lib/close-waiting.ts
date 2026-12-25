import { type SupportBrowser, activeSupportBrowser } from './follow-ups';
import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

import type { DbClient, DrizzleDB } from '@/server/db';
import { cmsAuditLog } from '@/server/db/schema/audit';

const days = z.number().int().min(3).max(365);
export const waitingTickets = z.strictObject({ olderThanDays: days });
export const closeWaiting = waitingTickets.extend({
  /** The number staff saw before they confirmed. */
  expected: z.number().int().min(1).max(100_000),
});

/** Only our answer is the last word here. A ticket that waits for staff is never swept. */
const waiting = (olderThanDays: number) => sql`status = 'awaiting_user'
  AND updated_at < (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(days => ${olderThanDays}::integer)`;

export async function countWaiting(
  tx: DbClient,
  ctx: SupportBrowser,
  olderThanDays: number
): Promise<number> {
  if (!(await activeSupportBrowser(tx, ctx)))
    throw new TRPCError({ code: 'FORBIDDEN' });
  const [row] = await tx.execute<{ total: number }>(
    sql`SELECT count(*)::int total FROM public.saas_tickets WHERE ${waiting(olderThanDays)}`
  );
  return row?.total ?? 0;
}

/** The member can still open the ticket and write again, so nobody is notified. */
export async function closeWaitingTickets(
  db: DrizzleDB,
  ctx: SupportBrowser,
  { olderThanDays, expected }: z.infer<typeof closeWaiting>
): Promise<number> {
  return db.transaction(async (tx) => {
    if (!(await activeSupportBrowser(tx, ctx, true)))
      throw new TRPCError({ code: 'FORBIDDEN' });
    const closed = await tx.execute(
      sql`UPDATE public.saas_tickets SET status = 'closed', closed_at = clock_timestamp() AT TIME ZONE 'UTC',
          updated_at = clock_timestamp() AT TIME ZONE 'UTC' WHERE ${waiting(olderThanDays)} RETURNING id`
    );
    if (closed.length > expected)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'More tickets match now. Check the number again.',
      });
    await tx.insert(cmsAuditLog).values({
      userId: ctx.session.user.id,
      action: 'support.closeWaiting',
      entityType: 'ticket',
      entityId: 'bulk',
      metadata: { olderThanDays, closed: closed.length },
    });
    return closed.length;
  });
}
