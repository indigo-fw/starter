/**
 * Ticket email handoffs. The calling transaction owns the optional staff window.
 *
 * Staff mail goes to the configured support inbox (`deps.getSupportEmail`),
 * never to the customer's org: a ticket is a conversation with the operator,
 * and org admins are usually the customer themselves. Customer mail is sent in
 * the customer's UI language because a logged-out customer otherwise never
 * learns that staff answered.
 *
 * Every function here is safe to fire-and-forget: failures are logged, never
 * thrown, so a mail outage cannot fail the ticket mutation that triggered it.
 */
import { getSupportDeps } from '@/core-support/deps';
import type { TicketMailBinding } from '@/core/lib/email/deps';
import { createLogger } from '@/core/lib/infra/logger';
import { getScope } from '@/core/lib/infra/scope';
import { currentSite, sitesEnabled } from '@/core/lib/site/registry';
import { DEFAULT_LOCALE, LOCALES } from '@/lib/constants';

const logger = createLogger('support-email');

export const TICKET_EMAIL_TEMPLATES = {
  staffNewTicket: 'support-ticket-new',
  staffCustomerReply: 'support-ticket-reply',
  customerStaffReply: 'support-ticket-answer',
} as const;

/** Enough to decide whether to open the ticket; the full text stays in-app. */
export const PREVIEW_MAX_CHARS = 200;

export interface TicketEmailCustomer {
  name: string | null;
  email: string;
  /** `user.lang` — null when the customer never picked a locale. */
  lang: string | null;
}

interface TicketEmailBase extends TicketMailBinding {
  subject: string;
  /** Message body that triggered the notification. */
  body: string;
  customer: TicketEmailCustomer;
}

export function buildPreview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > PREVIEW_MAX_CHARS
    ? `${flat.slice(0, PREVIEW_MAX_CHARS)}…`
    : flat;
}

function binding({
  ticketId,
  messageId,
  customerId,
  organizationId,
}: TicketMailBinding): TicketMailBinding {
  return { ticketId, messageId, customerId, organizationId };
}
function appUrl(): string {
  const site = currentSite();
  if ((sitesEnabled() && !site) || (!sitesEnabled() && getScope() !== null))
    return '';
  const base =
    site?.origin ??
    process.env.BETTER_AUTH_URL ??
    process.env.NEXT_PUBLIC_APP_URL;
  if (!base || !URL.canParse(base)) return '';
  const url = new URL(base);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    base.replace(/\/$/, '') !== url.origin
  )
    return '';
  if (
    url.protocol !== 'https:' &&
    !(
      url.protocol === 'http:' &&
      process.env.NODE_ENV !== 'production' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    )
  )
    return '';
  return url.origin;
}

/** Falls back to the default locale for unknown codes so a stale `lang` never breaks rendering. */
export function resolveCustomerLocale(lang: string | null | undefined): string {
  return lang && (LOCALES as readonly string[]).includes(lang)
    ? lang
    : DEFAULT_LOCALE;
}

/** Staff ticket page — `/dashboard` is a locale-free passthrough route. */
export function staffTicketUrl(ticketId: string): string {
  const origin = appUrl();
  return origin ? `${origin}/dashboard/settings/support/${ticketId}` : '';
}

/** Customer ticket page — public routes carry the locale prefix except for the default locale. */
export function customerTicketUrl(ticketId: string, locale: string): string {
  const prefix = locale === DEFAULT_LOCALE ? '' : `/${locale}`;
  const origin = appUrl();
  return origin ? `${origin}${prefix}/account/support/${ticketId}` : '';
}

async function sendToStaff(
  template: string,
  vars: Record<string, string>,
  ticket: TicketMailBinding
): Promise<void> {
  const { ticketId } = ticket;
  if (!vars.ticketUrl) return;
  const deps = getSupportDeps();
  try {
    const to = await deps.getSupportEmail();
    if (!to) {
      logger.warn('No support email configured; staff ticket email skipped', {
        template,
        ticketId,
      });
      return;
    }
    await deps.enqueueTemplateEmail(to, template, vars, DEFAULT_LOCALE, ticket);
  } catch {
    logger.error('Failed to enqueue staff ticket email', {
      template,
      ticketId,
    });
  }
}

async function announce(
  kind: 'ticket' | 'reply',
  { ticketId, messageId, subject, body, customer }: TicketEmailBase
): Promise<void> {
  const ticketUrl = staffTicketUrl(ticketId);
  if (!ticketUrl) return;
  try {
    await getSupportDeps().announceToStaff?.({
      kind,
      ticketId,
      messageId,
      subject,
      body,
      customerEmail: customer.email,
      ticketUrl,
    });
  } catch {
    logger.error('Failed to announce a ticket to staff', { kind, ticketId });
  }
}

export async function notifyStaffNewTicket(
  params: TicketEmailBase & { priority: string }
): Promise<void> {
  await announce('ticket', params);
  await sendToStaff(
    TICKET_EMAIL_TEMPLATES.staffNewTicket,
    {
      subject: params.subject,
      priority: params.priority,
      customerName: params.customer.name ?? '',
      customerEmail: params.customer.email,
      preview: buildPreview(params.body),
      ticketUrl: staffTicketUrl(params.ticketId),
    },
    binding(params)
  );
}

export async function notifyStaffCustomerReply(
  params: TicketEmailBase
): Promise<void> {
  await announce('reply', params);
  await sendToStaff(
    TICKET_EMAIL_TEMPLATES.staffCustomerReply,
    {
      subject: params.subject,
      customerName: params.customer.name ?? '',
      customerEmail: params.customer.email,
      preview: buildPreview(params.body),
      ticketUrl: staffTicketUrl(params.ticketId),
    },
    binding(params)
  );
}

export async function notifyCustomerStaffReply(
  params: TicketEmailBase
): Promise<void> {
  const deps = getSupportDeps();
  const locale = resolveCustomerLocale(params.customer.lang);
  const ticketUrl = customerTicketUrl(params.ticketId, locale);
  if (!ticketUrl) return;
  try {
    await deps.enqueueTemplateEmail(
      params.customer.email,
      TICKET_EMAIL_TEMPLATES.customerStaffReply,
      {
        name: params.customer.name ?? '',
        subject: params.subject,
        preview: buildPreview(params.body),
        ticketUrl,
      },
      locale,
      binding(params)
    );
  } catch {
    logger.error('Failed to enqueue customer ticket email', {
      ticketId: params.ticketId,
    });
  }
}
