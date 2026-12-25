import { saasTicketMessages } from '../schema/support-tickets';
import { TRPCError } from '@trpc/server';
import { and, count, desc, eq, sql } from 'drizzle-orm';

import type { DbClient } from '@/server/db';

/**
 * Customer messages allowed on a ticket before staff answers. Stops a single
 * ticket from becoming an unbounded stream of pings; closing the ticket is the
 * hard stop above this.
 */
export const UNANSWERED_REPLY_LIMIT = 8;

/** Counts customer messages since the last staff reply (all of them if staff never replied). */
export async function enforceUnansweredReplyLimit(
  db: DbClient,
  ticketId: string
): Promise<void> {
  const [lastStaff] = await db
    .select({ id: saasTicketMessages.id })
    .from(saasTicketMessages)
    .where(
      and(
        eq(saasTicketMessages.ticketId, ticketId),
        eq(saasTicketMessages.isStaff, true)
      )
    )
    .orderBy(desc(saasTicketMessages.createdAt), desc(saasTicketMessages.id))
    .limit(1);

  const [unanswered] = await db
    .select({ count: count() })
    .from(saasTicketMessages)
    .where(
      and(
        eq(saasTicketMessages.ticketId, ticketId),
        eq(saasTicketMessages.isStaff, false),
        ...(lastStaff
          ? [
              sql`(${saasTicketMessages.createdAt},${saasTicketMessages.id}) > (SELECT anchor.created_at,anchor.id FROM public.saas_ticket_messages anchor WHERE anchor.ticket_id=${ticketId} AND anchor.id=${lastStaff.id})`,
            ]
          : [])
      )
    )
    .limit(1);

  if ((unanswered?.count ?? 0) >= UNANSWERED_REPLY_LIMIT) {
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message:
        'You have reached the reply limit for this ticket. Please wait for our team to respond.',
    });
  }
}
