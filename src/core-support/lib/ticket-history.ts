import { saasTicketMessages as message } from '../schema/support-tickets';
import { visibleReply } from './reply-receipt';
import { displayStructuredTicketMessage } from './structured-ticket';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import type { DbClient } from '@/server/db';

export const ticketPage = z.object({
  id: z.string().uuid(),
  cursor: z.string().min(1).max(200).nullish(),
});
const pageSize = 50;

// The caller must authorize the parent on every page. Keep timestamp precision in PostgreSQL.
export async function ticketHistory(
  db: DbClient,
  ticket: { id: string; source: string },
  cursor?: string | null
) {
  const rows = await db
    .select()
    .from(message)
    .where(
      and(
        eq(message.ticketId, ticket.id),
        cursor
          ? sql`(${message.createdAt},${message.id}) < (SELECT anchor.created_at,anchor.id FROM ${message} AS anchor WHERE anchor.ticket_id=${ticket.id} AND anchor.id=${cursor})`
          : undefined
      )
    )
    .orderBy(desc(message.createdAt), desc(message.id))
    .limit(pageSize + 1);
  if (cursor && !rows.length)
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Ticket page is unavailable',
    });
  const messages = rows
    .slice(0, pageSize)
    .reverse()
    .map((row) => displayStructuredTicketMessage(ticket, visibleReply(row)));
  return {
    messages,
    nextCursor: rows.length > pageSize ? (messages[0]?.id ?? null) : null,
  };
}
