import { getSupportDeps } from '../deps';
import {
  saasTicketMessages as message,
  saasTickets as ticket,
} from '../schema/support-tickets';
import {
  TICKET_EMAIL_TEMPLATES,
  buildPreview,
  customerTicketUrl,
  resolveCustomerLocale,
  staffTicketUrl,
} from './email-notifications';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import type { TicketMailCheck } from '@/core/lib/email/deps';
import { DEFAULT_LOCALE } from '@/lib/constants';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member } from '@/server/db/schema/organization';

const binding = z
  .object({
    ticketId: z.uuid(),
    messageId: z.uuid(),
    customerId: z.string().min(1).max(200),
    organizationId: z.string().min(1).max(200),
  })
  .strict();

// Rebuild the preview using current committed data. A stale delivery must never
// reproduce a removed ticket, redacted reply or previous inbox address.
export const ticketMailAllowed: TicketMailCheck = async (
  input,
  to,
  template,
  vars,
  locale
) => {
  const checked = binding.safeParse(input);
  if (!checked.success) return false;
  const { ticketId, messageId, customerId, organizationId } = checked.data;
  const customer = template === TICKET_EMAIL_TEMPLATES.customerStaffReply;
  const initial = template === TICKET_EMAIL_TEMPLATES.staffNewTicket;
  if (
    !customer &&
    !initial &&
    template !== TICKET_EMAIL_TEMPLATES.staffCustomerReply
  )
    return false;
  const url = customer
    ? customerTicketUrl(ticketId, locale)
    : staffTicketUrl(ticketId);
  if (!url || url !== vars.ticketUrl) return false;
  if (
    !customer &&
    (locale !== DEFAULT_LOCALE ||
      to !== (await getSupportDeps().getSupportEmail()))
  )
    return false;
  // Banned customers retain the right to read appeals. Erasure and loss of
  // organization membership still block the notice.
  const [row] = await db
    .select({
      name: user.name,
      email: user.email,
      lang: user.lang,
      subject: ticket.subject,
      priority: ticket.priority,
      source: ticket.source,
      body: message.body,
    })
    .from(ticket)
    .innerJoin(user, eq(user.id, ticket.userId))
    .innerJoin(
      member,
      and(
        eq(member.userId, user.id),
        eq(member.organizationId, ticket.organizationId)
      )
    )
    .innerJoin(
      message,
      and(eq(message.ticketId, ticket.id), eq(message.id, messageId))
    )
    .where(
      and(
        eq(ticket.id, ticketId),
        eq(ticket.userId, customerId),
        eq(ticket.organizationId, organizationId),
        eq(message.isStaff, customer),
        userWritableCondition(customerId),
        customer ? eq(user.email, to) : eq(message.userId, customerId),
        customer ? eq(user.emailVerified, true) : undefined,
        customer ? sql`${user.isAnonymous} is not true` : undefined
      )
    )
    .limit(1);
  if (!row || row.subject !== vars.subject) return false;
  if (customer) {
    if (
      locale !== resolveCustomerLocale(row.lang) ||
      vars.name !== (row.name ?? '')
    )
      return false;
  } else if (
    vars.customerEmail !== row.email ||
    vars.customerName !== (row.name ?? '') ||
    (initial && vars.priority !== row.priority)
  )
    return false;
  let body = row.body;
  if (initial && row.source === 'chat') {
    const prefix = '**Chat transcript:**\n\n';
    if (!body.startsWith(prefix)) return false;
    body =
      '[Escalated from support chat] ' +
      body.slice(prefix.length, prefix.length + 512);
  }
  return vars.preview === buildPreview(body);
};
