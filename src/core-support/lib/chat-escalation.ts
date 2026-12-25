import type { SupportDeps } from '../deps';
import { saasSupportChatSessions as sessions } from '../schema/support-chat';
import {
  saasTicketMessages,
  saasTickets as tickets,
} from '../schema/support-tickets';
import { chatTranscript } from './chat-transcript';
import { claimStaffEmail } from './ticket-notify';
import { recordUnread } from './ticket-reads';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';

import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import type { DrizzleDB } from '@/server/db';
import { member } from '@/server/db/schema/organization';

export function escalateSupportChat(
  db: DrizzleDB,
  input: Parameters<SupportDeps['createTicketFromChat']>[0]
) {
  const { userId, orgId, subject, chatSessionId } = input;
  return withUserWrite(db, userId, async (tx) => {
    await input.authorize(tx);
    const [membership] = await tx
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.userId, userId), eq(member.organizationId, orgId)))
      .limit(1)
      .for('share');
    if (!membership) throw new TRPCError({ code: 'FORBIDDEN' });
    const [session] = await tx
      .select({ ticketId: sessions.ticketId, status: sessions.status })
      .from(sessions)
      .where(and(eq(sessions.id, chatSessionId), eq(sessions.userId, userId)))
      .limit(1)
      .for('update');
    if (!session) throw new TRPCError({ code: 'NOT_FOUND' });
    if (session.ticketId) {
      const [existing] = await tx
        .select({ id: tickets.id })
        .from(tickets)
        .where(
          and(
            eq(tickets.id, session.ticketId),
            eq(tickets.userId, userId),
            eq(tickets.organizationId, orgId),
            eq(tickets.source, 'chat'),
            eq(tickets.chatSessionId, chatSessionId)
          )
        )
        .limit(1);
      if (!existing) throw new TRPCError({ code: 'CONFLICT' });
      return { ticketId: existing.id, linked: true, replayed: true };
    }
    if (session.status === 'closed')
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Chat session is closed',
      });
    // Widget sends, replies and ticket linking all serialize on this parent.
    const transcript = await chatTranscript(tx, chatSessionId);
    if (!transcript)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Send a message before opening a ticket',
      });
    const ticketId = crypto.randomUUID();
    await tx.insert(tickets).values({
      id: ticketId,
      organizationId: orgId,
      userId,
      subject,
      status: 'open',
      priority: 'normal',
      source: 'chat',
      chatSessionId,
    });
    const messageId = crypto.randomUUID();
    await tx.insert(saasTicketMessages).values({
      id: messageId,
      ticketId,
      userId,
      isStaff: false,
      body: `**Chat transcript:**\n\n${transcript}`,
    });
    await recordUnread(tx, ticketId, messageId);
    await claimStaffEmail(tx, ticketId);
    await tx
      .update(sessions)
      .set({ status: 'escalated', ticketId, subject })
      .where(eq(sessions.id, chatSessionId));
    return {
      ticketId,
      linked: true,
      replayed: false,
      messageId,
      committedPreview: transcript.slice(0, 512),
    };
  });
}
