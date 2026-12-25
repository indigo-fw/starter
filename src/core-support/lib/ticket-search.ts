import { getSupportDeps } from '../deps';
import { saasTickets as ticket } from '../schema/support-tickets';
import { type SupportBrowser, activeSupportBrowser } from './follow-ups';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, or, sql } from 'drizzle-orm';
import { z } from 'zod';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import type { DrizzleDB } from '@/server/db';
import { user } from '@/server/db/schema/auth';

export const ticketSearch = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine(
        (q) => !/[\p{Cc}]/u.test(q) && (q.length >= 3 || /^[1-9]\d?$/.test(q))
      ),
    cursor: z.string().uuid().optional(),
  })
  .strict();

export function searchTickets(
  db: DrizzleDB,
  ctx: SupportBrowser,
  input: z.infer<typeof ticketSearch>
) {
  const { query, cursor } = ticketSearch.parse(input);
  return db.transaction(async (tx) => {
    if (!(await activeSupportBrowser(tx, ctx, true)))
      throw new TRPCError({ code: 'FORBIDDEN' });
    const numeric =
      /^[1-9][0-9]{0,19}$/.test(query) &&
      BigInt(query) <= BigInt('18446744073709551615');
    const legacy = numeric ? getSupportDeps().legacyTicketKey?.(query) : null;
    // Literal contains avoids interpreting customer input as LIKE or regex syntax.
    const matches = or(
      eq(ticket.id, query.toLowerCase()),
      legacy
        ? and(eq(ticket.id, legacy.id), eq(ticket.source, legacy.source))
        : undefined,
      query.length >= 3
        ? sql`strpos(lower(${ticket.subject}),lower(${query}))>0`
        : undefined,
      query.length >= 3
        ? sql`strpos(lower(${user.name}),lower(${query}))>0`
        : undefined,
      query.length >= 3
        ? sql`strpos(lower(${user.email}),lower(${query}))>0`
        : undefined
    );
    const rows = await tx
      .select({
        id: ticket.id,
        subject: ticket.subject,
        createdAt: ticket.createdAt,
      })
      .from(ticket)
      .innerJoin(user, eq(ticket.userId, user.id))
      .where(
        and(
          matches,
          userWritableCondition(sql`${user.id}`),
          cursor
            ? sql`(${ticket.createdAt},${ticket.id}) < (SELECT anchor.created_at,anchor.id FROM ${ticket} AS anchor WHERE anchor.id=${cursor})`
            : undefined
        )
      )
      .orderBy(desc(ticket.createdAt), desc(ticket.id))
      .limit(21);
    const items = rows.slice(0, 20);
    return {
      items,
      nextCursor: rows.length > 20 ? (items.at(-1)?.id ?? null) : null,
    };
  });
}
