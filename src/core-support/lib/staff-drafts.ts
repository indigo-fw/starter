import { saasTicketMessages, saasTickets } from '../schema/support-tickets';
import { type SupportBrowser, activeSupportBrowser } from './follow-ups';
import { attachSupportFile } from './private-files';
import {
  assertSeenTicket,
  replyReceipt,
  replyTime,
  sealReply,
  seenTicket,
  statusFields,
  supportStatus,
} from './reply-receipt';
import { resetStaffEmail } from './ticket-notify';
import { recordUnread } from './ticket-reads';
import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import type { DbClient, DrizzleDB } from '@/server/db';

const revision = z.string().uuid();
const ticketId = z.string().uuid();
const body = z.string().trim().min(1).max(5000);
export const draftChange = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('save'),
      ticketId,
      body,
      expected: revision.nullable(),
    })
    .strict(),
  z
    .object({ action: z.literal('discard'), ticketId, expected: revision })
    .strict(),
]);
export const staffReply = z
  .object({
    ticketId,
    body,
    requestId: z.uuidv4().optional(),
    seen: seenTicket.optional(),
    statusAfter: supportStatus.optional(),
    draftRevision: revision.optional(),
    fileId: revision.optional(),
  })
  .strict();
type Draft = { revision: string; body: string; author: string; editor: string };

function stale(): never {
  throw new TRPCError({
    code: 'CONFLICT',
    message: 'The draft changed. Refresh the ticket before continuing.',
  });
}

async function installed(db: DbClient) {
  const [row] = await db.execute<{ ready: boolean }>(
    sql`SELECT to_regclass('public.saas_support_staff_drafts') IS NOT NULL AS ready`
  );
  return row?.ready === true;
}

async function findDraft(db: DbClient, id: string) {
  const [draft] = await db.execute<Draft>(
    sql`SELECT revision::text,body,drafted_by_id AS author,edited_by_id AS editor FROM public.saas_support_staff_drafts WHERE ticket_id=${id} LIMIT 1`
  );
  return draft ?? null;
}

export async function readStaffDraft(
  db: DbClient,
  ctx: SupportBrowser,
  ticket: { id: string; userId: string }
) {
  if (
    ctx.session.user.id === ticket.userId ||
    !(await activeSupportBrowser(db, ctx)) ||
    !(await installed(db))
  )
    return { available: false, draft: null };
  return { available: true, draft: await findDraft(db, ticket.id) };
}

export async function lockTicket(
  tx: DbClient,
  ctx: SupportBrowser,
  id: string
) {
  if (!(await activeSupportBrowser(tx, ctx, true)))
    throw new TRPCError({ code: 'FORBIDDEN' });
  const [ticket] = await tx
    .select()
    .from(saasTickets)
    .where(
      and(
        eq(saasTickets.id, id),
        userWritableCondition(sql`${saasTickets.userId}`)
      )
    )
    .limit(1)
    .for('update');
  if (!ticket)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Ticket not found' });
  if (ticket.userId === ctx.session.user.id)
    throw new TRPCError({ code: 'FORBIDDEN' });
  return ticket;
}

export async function changeStaffDraft(
  db: DrizzleDB,
  ctx: SupportBrowser,
  input: z.infer<typeof draftChange>
) {
  return db.transaction(async (tx) => {
    const actor = ctx.session.user.id;
    const ticket = await lockTicket(tx, ctx, input.ticketId);
    if (!(await installed(tx)))
      throw new TRPCError({ code: 'PRECONDITION_FAILED' });
    const previous = await findDraft(tx, ticket.id);
    if ((previous?.revision ?? null) !== input.expected) stale();
    if (input.action === 'discard') {
      await tx.execute(
        sql`DELETE FROM public.saas_support_staff_drafts WHERE ticket_id=${ticket.id} AND revision=${input.expected}::uuid`
      );
      return { revision: null };
    }
    if (ticket.status === 'closed')
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Ticket is closed' });
    const version = crypto.randomUUID();
    await tx.execute(sql`INSERT INTO public.saas_support_staff_drafts (ticket_id,revision,drafted_by_id,edited_by_id,body)
     VALUES (${ticket.id},${version}::uuid,${actor},${actor},${input.body})
     ON CONFLICT(ticket_id) DO UPDATE SET revision=EXCLUDED.revision,edited_by_id=EXCLUDED.edited_by_id,body=EXCLUDED.body,updated_at=clock_timestamp()`);
    return { revision: version };
  });
}

export async function commitStaffReply(
  db: DrizzleDB,
  ctx: SupportBrowser,
  input: z.infer<typeof staffReply>,
  site: string | null = null
) {
  return db.transaction(async (tx) => {
    const actor = ctx.session.user.id;
    const ticket = await lockTicket(tx, ctx, input.ticketId);
    if (input.statusAfter !== undefined && (!input.requestId || !input.seen))
      throw new TRPCError({ code: 'BAD_REQUEST' });
    const attempt = await replyReceipt(
      tx,
      ticket,
      { actor, staff: true, site },
      input
    );
    if (attempt.replay)
      return {
        ticket,
        messageId: attempt.id,
        now: attempt.created,
        replay: true,
      };
    if (input.seen) await assertSeenTicket(tx, ticket, input.seen);
    if (ticket.status === 'closed')
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Ticket is closed' });
    const current = (await installed(tx))
      ? await findDraft(tx, input.ticketId)
      : null;
    if (
      current?.revision !== input.draftRevision ||
      (current && current.body !== input.body)
    )
      stale();
    const messageId = attempt.id;
    const now = new Date();
    await tx.insert(saasTicketMessages).values({
      id: messageId,
      ticketId: ticket.id,
      userId: actor,
      isStaff: true,
      body: input.body,
      createdAt: replyTime(ticket.id),
    });
    await attachSupportFile(
      tx,
      input.fileId,
      actor,
      { ticketId: ticket.id, staff: true },
      messageId
    );
    await sealReply(tx, attempt);
    await recordUnread(tx, ticket.id, messageId);
    await resetStaffEmail(tx, ticket.id);
    if (current) {
      const [claimed] = await tx.execute<{ revision: string }>(
        sql`DELETE FROM public.saas_support_staff_drafts WHERE ticket_id=${ticket.id} AND revision=${current.revision}::uuid RETURNING revision`
      );
      if (!claimed) stale();
      await tx.execute(sql`INSERT INTO public.saas_support_reply_authorship (message_id,revision,drafted_by_id,edited_by_id)
       VALUES(${messageId},${current.revision}::uuid,${current.author},${current.editor})`);
    }
    await tx
      .update(saasTickets)
      .set({
        ...statusFields(input.statusAfter ?? 'awaiting_user', now),
        assignedTo: ticket.assignedTo ?? actor,
      })
      .where(eq(saasTickets.id, ticket.id));
    return { ticket, messageId, now, replay: false };
  });
}
