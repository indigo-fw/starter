import { saasTicketMessages, saasTickets } from '../schema/support-tickets';
import { replyTime } from './reply-receipt';
import { structuredTicketSourceSchema } from './structured-ticket-contract';
import { recordUnread } from './ticket-reads';
import { enforceUnansweredReplyLimit } from './unanswered-limit';
import { TRPCError } from '@trpc/server';
import { and, count, desc, eq, gte, notInArray, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import type { DrizzleDBOrTx } from '@/server/db';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const intakeMarker = /^\[indigo-intake:v1:([a-f0-9]{64}):([a-f0-9]{64})\]\n/;
function scopeDigest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}
/** Strip only the server-created first-message envelope from ordinary customer/staff ticket views. */
export function displayStructuredTicketMessage<
  T extends { id: string; body: string },
>(ticket: { id: string; source: string }, message: T): T {
  if (
    ticket.source === 'form' ||
    ticket.source === 'chat' ||
    ticket.source === 'staff_outbound' ||
    ticket.id !== message.id
  )
    return message;
  return { ...message, body: message.body.replace(intakeMarker, '') };
}
const uuid = z
  .string()
  .uuid()
  .transform((value) => value.toLowerCase());
const scopeSchema = z
  .object({
    id: uuid,
    userId: uuid,
    organizationId: uuid,
    scopeKey: z.string().min(1).max(128),
    source: structuredTicketSourceSchema,
  })
  .strict();
const createSchema = scopeSchema
  .extend({
    requestHash: z.string().regex(/^[a-f0-9]{64}$/),
    subject: z.string().trim().min(1).max(255),
    body: z.string().trim().min(1).max(4900),
  })
  .strict();
type Scope = z.infer<typeof scopeSchema>;
export interface StructuredTicketReceipt {
  ticketId: string;
  requestHash: string;
}
/** An immutable first-message marker is a receipt, not an attachment or a public URL. Staff still see the ordinary ticket/body. */
export async function readStructuredTicket(
  tx: DrizzleDBOrTx,
  value: Readonly<Scope>
): Promise<StructuredTicketReceipt | null> {
  const input = scopeSchema.parse(value);
  const [row] = await tx
    .select({ body: saasTicketMessages.body })
    .from(saasTickets)
    .innerJoin(
      saasTicketMessages,
      and(
        eq(saasTicketMessages.ticketId, saasTickets.id),
        eq(saasTicketMessages.id, input.id),
        eq(saasTicketMessages.userId, input.userId),
        eq(saasTicketMessages.isStaff, false)
      )
    )
    .where(
      and(
        eq(saasTickets.id, input.id),
        eq(saasTickets.userId, input.userId),
        eq(saasTickets.organizationId, input.organizationId),
        eq(saasTickets.source, input.source)
      )
    )
    .limit(1);
  if (!row) return null;
  const marker = intakeMarker.exec(row.body);
  if (marker && marker[1] !== scopeDigest(input.scopeKey)) return null;
  const hash = marker?.[2];
  if (!hash)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Support receipt is unavailable',
    });
  return { ticketId: input.id, requestHash: hash };
}
type Intake = z.infer<typeof createSchema>;
async function lockIntake(tx: DrizzleDBOrTx, input: Intake) {
  await tx
    .insert(userWriteFences)
    .values({ userId: input.userId })
    .onConflictDoNothing();
  const [fence] = await tx
    .select({ blockedAt: userWriteFences.blockedAt })
    .from(userWriteFences)
    .where(eq(userWriteFences.userId, input.userId))
    .limit(1)
    .for('share');
  if (!fence || fence.blockedAt)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Account writes are blocked',
    });
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${'indigo-support-intake-user:' + input.userId},0))`
  );
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${'indigo-support-intake-id:' + input.id},0))`
  );
}
/** Caller supplies the current authenticated scope. Uses only its borrowed transaction; never mail, global DB or a nested transaction. */
export async function createStructuredTicket(
  tx: DrizzleDBOrTx,
  value: Readonly<Intake>
): Promise<StructuredTicketReceipt> {
  const input = createSchema.parse(value);
  await lockIntake(tx, input);
  return createLocked(tx, input);
}

async function createLocked(tx: DrizzleDBOrTx, input: Intake) {
  const scope = {
    id: input.id,
    userId: input.userId,
    organizationId: input.organizationId,
    source: input.source,
    scopeKey: input.scopeKey,
  };
  const prior = await readStructuredTicket(tx, scope);
  if (prior) {
    if (prior.requestHash !== input.requestHash)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Support request differs from its receipt',
      });
    return prior;
  }
  const [occupied] = await tx
    .select({ id: saasTickets.id })
    .from(saasTickets)
    .where(eq(saasTickets.id, input.id))
    .limit(1);
  if (occupied)
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Support request ID is unavailable',
    });
  const [usage] = await tx
    .select({ count: count() })
    .from(saasTickets)
    .where(
      and(
        eq(saasTickets.userId, input.userId),
        gte(saasTickets.createdAt, new Date(Date.now() - 3_600_000))
      )
    );
  if ((usage?.count ?? 0) >= 10)
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: 'Please wait before creating another support ticket',
    });
  await tx.insert(saasTickets).values({
    id: input.id,
    userId: input.userId,
    organizationId: input.organizationId,
    subject: input.subject,
    source: input.source,
    status: 'open',
    priority: 'normal',
  });
  await tx.insert(saasTicketMessages).values({
    id: input.id,
    ticketId: input.id,
    userId: input.userId,
    isStaff: false,
    body:
      '[indigo-intake:v1:' +
      scopeDigest(input.scopeKey) +
      ':' +
      input.requestHash +
      ']\n' +
      input.body,
  });
  await recordUnread(tx, input.id, input.id);
  return { ticketId: input.id, requestHash: input.requestHash };
}

/** One open thread per owner, organization, source and trusted site. The initial
 * envelope binds the site. Subsequent message UUIDs bind the exact displayed
 * body (including the server-built target reference), even after closure. */
export async function appendStructuredTicket(
  tx: DrizzleDBOrTx,
  value: Readonly<Intake>,
  beforeAppend?: (ticketId: string | null) => Promise<void>
) {
  const input = createSchema.parse(value);
  await lockIntake(tx, input);
  const group = and(
    eq(saasTickets.userId, input.userId),
    eq(saasTickets.organizationId, input.organizationId),
    eq(saasTickets.source, input.source)
  );
  const envelope = '[indigo-intake:v1:' + scopeDigest(input.scopeKey) + ':';
  const [prior] = await tx
    .select({
      ticketId: saasTicketMessages.ticketId,
      userId: saasTicketMessages.userId,
      isStaff: saasTicketMessages.isStaff,
      body: saasTicketMessages.body,
    })
    .from(saasTicketMessages)
    .where(eq(saasTicketMessages.id, input.id))
    .limit(1);
  if (prior) {
    const first = await readStructuredTicket(tx, {
      id: prior.ticketId,
      userId: input.userId,
      organizationId: input.organizationId,
      scopeKey: input.scopeKey,
      source: input.source,
    });
    const body = displayStructuredTicketMessage(
      { id: prior.ticketId, source: input.source },
      { id: input.id, body: prior.body }
    ).body;
    if (
      !first ||
      prior.isStaff ||
      prior.userId !== input.userId ||
      body !== input.body ||
      (input.id === prior.ticketId && first.requestHash !== input.requestHash)
    )
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Support request differs from its receipt',
      });
    return { ticketId: prior.ticketId, replayed: true };
  }
  const [thread] = await tx
    .select({ id: saasTickets.id })
    .from(saasTickets)
    .innerJoin(
      saasTicketMessages,
      and(
        eq(saasTicketMessages.ticketId, saasTickets.id),
        eq(saasTicketMessages.id, saasTickets.id),
        eq(saasTicketMessages.userId, input.userId),
        eq(saasTicketMessages.isStaff, false)
      )
    )
    .where(
      and(
        group,
        notInArray(saasTickets.status, ['closed', 'resolved']),
        sql`starts_with(${saasTicketMessages.body}, ${envelope})`
      )
    )
    .orderBy(desc(saasTickets.createdAt), desc(saasTickets.id))
    .limit(1)
    .for('update', { of: saasTickets });
  await beforeAppend?.(thread?.id ?? null);
  if (!thread) {
    const created = await createLocked(tx, input);
    return { ticketId: created.ticketId, replayed: false };
  }
  await enforceUnansweredReplyLimit(tx, thread.id);
  await tx.insert(saasTicketMessages).values({
    id: input.id,
    ticketId: thread.id,
    createdAt: replyTime(thread.id),
    userId: input.userId,
    isStaff: false,
    body: input.body,
  });
  await tx
    .update(saasTickets)
    .set({ updatedAt: new Date(), status: 'awaiting_admin', resolvedAt: null })
    .where(and(eq(saasTickets.id, thread.id), group));
  await recordUnread(tx, thread.id, input.id);
  return { ticketId: thread.id, replayed: false };
}
