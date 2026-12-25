/**
 * Email queue + worker — enqueue emails via BullMQ with SMTP fallback.
 */
import type { InboxJob } from '../auth/inbox-change';
import { createLogger, markLogged } from '../infra/logger';
import { createQueue, createWorker } from '../infra/queue';
import {
  type TicketMailBinding,
  getEmailDeps,
  ownerNoticeCurrent,
  ticketMailCurrent,
} from './deps';
import { renderTemplate } from './template';
import {
  type SendEmailOptions,
  isAnonymizedAddress,
  isPermanentEmailError,
  isValidEmail,
  sendEmail,
} from './transport';
import { UnrecoverableError } from 'bullmq';

const logger = createLogger('Email');

// ---------------------------------------------------------------------------
// Job payloads
// ---------------------------------------------------------------------------

/** Per-message delivery options carried through the queue. */
export type EnqueueEmailOptions = Pick<
  SendEmailOptions,
  'replyTo' | 'headers'
> & {
  /**
   * Marks this as BULK mail on a named channel (`marketing`, `digest`, …) and
   * opts it into the consent path: the send is skipped if the user muted the
   * channel, RFC 8058 one-click headers are attached, and `{{unsubscribeUrl}}`
   * becomes available to the template.
   *
   * Requires `userId`. Omit both for transactional mail — password resets and
   * verification must never be suppressed by a newsletter opt-out.
   */
  channel?: string;
  /** Recipient's user id. Required with `channel`; ignored without it. */
  userId?: string;
  /** Transactional notice for exactly one current account, independent of marketing preferences. */
  accountId?: string;
  /** Organization billing notices require current ownership at dispatch. */
  ownerOrganizationId?: string;
  /** Billing state at claim time, never passed to the template. */
  ownerRevision?: string;
  ticket?: TicketMailBinding;
};

type Bulk = { userId: string; channel: string; revision: string };
interface EmailJob extends EnqueueEmailOptions {
  bulk?: Bulk;
  to: string;
  template: string;
  data: Record<string, string>;
  locale: string;
}

interface RawEmailJob extends EnqueueEmailOptions {
  bulk?: Bulk;
  to: string;
  subject: string;
  html: string;
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

const emailQueue = createQueue('email');

const DEFAULT_RETRY = {
  attempts: 6,
  backoff: { type: 'exponential' as const, delay: 5 * 60_000 },
};

function ownerNotice(template?: string) {
  return (
    template === 'subscription-expiring' ||
    template === 'subscription-expired' ||
    template === 'subscription-canceled' ||
    template === 'renewal-failed' ||
    template === 'renewal-suspended' ||
    template === 'renewal-card-needed' ||
    template === 'trial-ending'
  );
}
function ticketNotice(template?: string) {
  return (
    template === 'support-ticket-new' ||
    template === 'support-ticket-reply' ||
    template === 'support-ticket-answer'
  );
}
function accountLink(template?: string) {
  return template === 'verify-email' || template === 'password-reset';
}

// Signed opt-out links remain usable long after delivery. Keep the payload
// for retries, then discard it on either terminal outcome.
function getRetryPolicy(privateJob: boolean, bulk = false) {
  const retention = privateJob
    ? { removeOnComplete: true, removeOnFail: true }
    : {};
  try {
    const { retryPolicy = DEFAULT_RETRY, bulkRetryPolicy = retryPolicy } =
      getEmailDeps();
    return { ...(bulk ? bulkRetryPolicy : retryPolicy), ...retention };
  } catch {
    return { ...DEFAULT_RETRY, ...retention };
  }
}

/**
 * Drop malformed and GDPR-anonymized addresses before they enter the queue —
 * a bad address would otherwise burn every retry attempt over hours.
 */
function filterRecipients(
  recipients: string[],
  context: Record<string, unknown>
): string[] {
  const anonymized = recipients.filter(isAnonymizedAddress);
  if (anonymized.length > 0) {
    logger.warn('Refusing to email GDPR-deleted recipient(s)', {
      ...context,
      count: anonymized.length,
    });
  }
  return recipients.filter((e) => isValidEmail(e) && !isAnonymizedAddress(e));
}

/**
 * Resolve the consent side of a bulk send: is this channel still enabled for
 * the user, and what unsubscribe URL/headers should ride along?
 * Returns null when the send must be skipped entirely.
 *
 * Transactional mail (no `channel`) short-circuits with an empty result — it is
 * independent of marketing preferences and never carries unsubscribe headers.
 */
function subscriptionHeaderNames(headers?: Record<string, string>) {
  return Object.keys(headers ?? {}).filter((key) =>
    /^list-unsubscribe(?:-post)?$/i.test(key.trim())
  );
}
function subscriptionHeaders(headers?: Record<string, string>) {
  return subscriptionHeaderNames(headers).length > 0;
}
async function resolveChannel(
  opts: EnqueueEmailOptions,
  recipients: string[],
  template?: string,
  vars?: Record<string, string>,
  locale?: string
): Promise<{
  accountId?: string;
  bulk?: Bulk;
  headers?: Record<string, string>;
  unsubscribeUrl?: string;
} | null> {
  if (subscriptionHeaders(opts.headers)) return null;
  if (opts.ticket !== undefined || ticketNotice(template)) {
    const [to] = recipients;
    if (
      !to ||
      recipients.length !== 1 ||
      opts.channel !== undefined ||
      opts.userId !== undefined ||
      opts.accountId !== undefined ||
      opts.ownerOrganizationId !== undefined ||
      opts.ownerRevision !== undefined ||
      !(await mayDeliver(
        to,
        opts.headers,
        undefined,
        undefined,
        template,
        vars,
        undefined,
        undefined,
        opts.ticket,
        locale
      ))
    )
      return null;
    return {};
  }
  if (opts.ownerOrganizationId !== undefined || ownerNotice(template)) {
    if (!opts.accountId || !ownerNotice(template) || !opts.ownerOrganizationId)
      return null;
  }
  if (opts.accountId !== undefined || accountLink(template)) {
    const [to] = recipients;
    if (
      !opts.accountId ||
      !to ||
      recipients.length !== 1 ||
      opts.channel !== undefined ||
      opts.userId !== undefined ||
      !(await mayDeliver(
        to,
        opts.headers,
        undefined,
        opts.accountId,
        template,
        vars,
        opts.ownerOrganizationId,
        opts.ownerRevision
      ))
    )
      return null;
    return { accountId: opts.accountId };
  }
  if (opts.channel === undefined) return {};
  const { userId, channel } = opts;
  const [to] = recipients;
  if (!userId || !channel || !to || recipients.length !== 1) return null;
  const { deliveryRevision } = await import('./delivery');
  const revision = await deliveryRevision(userId, channel, to);
  if (!revision) return null;
  const { buildUnsubscribe } = await import('./channels');
  const { url, headers } = await buildUnsubscribe(userId, channel);
  return {
    bulk: { userId, channel, revision },
    headers: { ...opts.headers, ...headers },
    unsubscribeUrl: url,
  };
}

// Jobs created before the binding existed have one-click headers but no
// verifiable recipient. Refuse them instead of treating them as transactional.
async function mayDeliver(
  to: string,
  headers?: Record<string, string>,
  bulk?: Bulk,
  accountId?: string,
  template?: string,
  vars?: Record<string, string>,
  ownerOrganizationId?: string,
  ownerRevision?: string,
  ticket?: TicketMailBinding,
  locale?: string
) {
  if (ticketNotice(template) || ticket !== undefined) {
    if (
      !ticket ||
      !template ||
      !ticketNotice(template) ||
      !vars ||
      !locale ||
      bulk ||
      accountId !== undefined ||
      ownerOrganizationId !== undefined ||
      ownerRevision !== undefined ||
      subscriptionHeaders(headers) ||
      !to ||
      /[\s,;<>]/.test(to)
    )
      return false;
    return ticketMailCurrent(ticket, to, template, vars, locale);
  }
  if (ownerNotice(template) || ownerOrganizationId !== undefined) {
    if (
      !template ||
      !ownerNotice(template) ||
      !accountId ||
      !ownerOrganizationId ||
      typeof ownerRevision !== 'string' ||
      !/^[0-9a-f]{64}$/.test(ownerRevision) ||
      !vars
    )
      return false;
    if (
      !(await ownerNoticeCurrent(
        ownerOrganizationId,
        template,
        ownerRevision,
        vars
      ))
    )
      return false;
  }
  if (accountId !== undefined || accountLink(template)) {
    if (!accountId || bulk || subscriptionHeaders(headers)) return false;
    const { accountDeliveryAllowed } = await import('./delivery');
    return accountDeliveryAllowed(
      accountId,
      to,
      template,
      vars,
      ownerOrganizationId
    );
  }
  if (!bulk) return !subscriptionHeaders(headers);
  if (
    !bulk.userId ||
    !bulk.channel ||
    !bulk.revision ||
    !headers ||
    subscriptionHeaderNames(headers).length !== 2
  )
    return false;
  const { deliveryRevision, currentUnsubscribeLink } =
    await import('./delivery');
  const link = currentUnsubscribeLink(bulk.userId, bulk.channel, headers);
  if (!link || (template !== undefined && vars?.unsubscribeUrl !== link))
    return false;
  if ((await deliveryRevision(bulk.userId, bulk.channel, to)) !== bulk.revision)
    return false;
  // Consent lookup can outlast the signed link or its site configuration.
  return currentUnsubscribeLink(bulk.userId, bulk.channel, headers) === link;
}

/**
 * Enqueue a templated email.
 * Validates recipients, carries locale through the queue for template resolution.
 */
export async function enqueueTemplateEmail(
  to: string | string[],
  template: string,
  vars: Record<string, string>,
  locale = 'en',
  opts: EnqueueEmailOptions = {}
): Promise<void> {
  const recipients = Array.isArray(to) ? to : [to];
  const valid = filterRecipients(recipients, { template });

  if (valid.length === 0) {
    logger.warn('No valid recipients, skipping enqueue', {
      template,
      recipientCount: recipients.length,
    });
    return;
  }

  const consent = await resolveChannel(
    opts,
    recipients,
    template,
    vars,
    locale
  );
  if (!consent) return;
  const headers = consent.headers ?? opts.headers;
  if (consent.unsubscribeUrl) {
    vars = { ...vars, unsubscribeUrl: consent.unsubscribeUrl };
  }

  if (emailQueue) {
    await emailQueue.add(
      'send-template',
      {
        to: valid.join(','),
        template,
        data: vars,
        ...(opts.ticket ? { ticket: opts.ticket } : {}),
        ...(opts.ownerOrganizationId
          ? {
              ownerOrganizationId: opts.ownerOrganizationId,
              ownerRevision: opts.ownerRevision,
            }
          : {}),
        locale,
        replyTo: opts.replyTo,
        headers,
        ...(consent.bulk ? { bulk: consent.bulk } : {}),
        ...(consent.accountId ? { accountId: consent.accountId } : {}),
      } satisfies EmailJob,
      getRetryPolicy(
        !!(consent.accountId || consent.bulk || opts.ticket),
        !!consent.bulk
      )
    );
  } else {
    // No Redis — render and send synchronously in dev
    logger.info('Sending template directly', {
      template,
      recipientCount: valid.length,
    });
    const deps = getEmailDeps();
    const branding = await deps.getBranding();
    const extraLayoutVars =
      typeof deps.extraLayoutVars === 'function'
        ? deps.extraLayoutVars()
        : deps.extraLayoutVars;
    const { subject, html } = await renderTemplate(
      template,
      vars,
      locale,
      branding,
      {
        templatesDir: deps.templatesDir,
        getTemplateOverride: deps.getTemplateOverride,
        extraLayoutVars,
      }
    );
    if (
      !(await mayDeliver(
        valid.join(','),
        headers,
        consent.bulk,
        consent.accountId,
        template,
        vars,
        opts.ownerOrganizationId,
        opts.ownerRevision,
        opts.ticket,
        locale
      ))
    )
      return;
    await sendEmail(valid, subject, html, {
      replyTo: opts.replyTo,
      headers,
      bulk: !!consent.bulk,
    });
  }
}

async function resolveInboxLetter(data: unknown) {
  const { inboxLetter } = await import('../auth/inbox-change');
  const { db } = await import('@/server/db');
  return inboxLetter(db, data);
}
async function sendInboxCode(data: unknown) {
  const letter = await resolveInboxLetter(data);
  if (!letter) return;
  await sendEmail(letter.to, letter.subject, letter.html);
}
export async function enqueueInboxCode(data: InboxJob) {
  if (emailQueue) {
    if (!(await resolveInboxLetter(data)))
      throw new Error('Inbox change unavailable');
    await emailQueue.add('inbox-code', data, getRetryPolicy(true));
  } else await sendInboxCode(data);
}

/**
 * Enqueue a raw HTML email (e.g. form submission notifications).
 * No template rendering — HTML is pre-built by the caller.
 */
export async function enqueueEmail(
  payload: {
    to: string;
    subject: string;
    html: string;
  } & EnqueueEmailOptions
): Promise<void> {
  const [valid] = filterRecipients([payload.to], { kind: 'raw' });
  if (!valid) {
    logger.warn('Invalid recipient, skipping enqueue');
    return;
  }

  const consent = await resolveChannel(payload, [valid]);
  if (!consent) return;
  const headers = consent.headers ?? payload.headers;

  if (emailQueue) {
    await emailQueue.add(
      'send-raw',
      {
        to: payload.to,
        subject: payload.subject,
        html: payload.html,
        replyTo: payload.replyTo,
        headers,
        ...(consent.bulk ? { bulk: consent.bulk } : {}),
        ...(consent.accountId ? { accountId: consent.accountId } : {}),
      } satisfies RawEmailJob,
      getRetryPolicy(!!(consent.accountId || consent.bulk), !!consent.bulk)
    );
  } else {
    logger.info('Sending raw mail directly');
    if (
      !(await mayDeliver(payload.to, headers, consent.bulk, consent.accountId))
    )
      return;
    await sendEmail(payload.to, payload.subject, payload.html, {
      replyTo: payload.replyTo,
      headers,
      bulk: !!consent.bulk,
    });
  }
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

/**
 * Initialize email worker with rate limiting.
 * Defaults: concurrency 5, rate 5/min (300/hour SMTP limit).
 * Override via `setEmailDeps({ concurrency, rateLimiter })`.
 */
export function startEmailWorker(): void {
  let deps: ReturnType<typeof getEmailDeps> | null = null;
  try {
    deps = getEmailDeps();
  } catch {
    /* deps not set yet — use defaults */
  }

  const concurrency = deps?.concurrency ?? 5;
  const limiter = deps?.rateLimiter ?? { max: 5, duration: 60_000 };

  const worker = createWorker(
    'email',
    async (job) => {
      try {
        if (job.name === 'inbox-code') {
          await sendInboxCode(job.data);
          return;
        }
        if (job.name === 'send-raw') {
          const raw = job.data as RawEmailJob;
          if (!(await mayDeliver(raw.to, raw.headers, raw.bulk, raw.accountId)))
            return;
          await sendEmail(raw.to, raw.subject, raw.html, {
            replyTo: raw.replyTo,
            headers: raw.headers,
            bulk: !!raw.bulk,
          });
          logger.info('Raw email sent');
          return;
        }

        // Template email
        const {
          to,
          template,
          data,
          locale,
          replyTo,
          headers,
          bulk,
          accountId,
          ownerOrganizationId,
          ownerRevision,
          ticket,
        } = job.data as EmailJob;
        const d = getEmailDeps();
        const branding = await d.getBranding();
        const extraVars =
          typeof d.extraLayoutVars === 'function'
            ? d.extraLayoutVars()
            : d.extraLayoutVars;
        const { subject, html } = await renderTemplate(
          template,
          data,
          locale,
          branding,
          {
            templatesDir: d.templatesDir,
            getTemplateOverride: d.getTemplateOverride,
            extraLayoutVars: extraVars,
          }
        );

        const recipients = to.includes(',')
          ? to.split(',').map((e) => e.trim())
          : to;
        if (
          !(await mayDeliver(
            to,
            headers,
            bulk,
            accountId,
            template,
            data,
            ownerOrganizationId,
            ownerRevision,
            ticket,
            locale
          ))
        )
          return;
        await sendEmail(recipients, subject, html, {
          replyTo,
          headers,
          bulk: !!bulk,
        });

        logger.info('Email sent', {
          template,
          recipientCount: Array.isArray(recipients) ? recipients.length : 1,
        });
      } catch (err) {
        if (isPermanentEmailError(err)) {
          // No provider and no retry will help — fail the job now rather than
          // after the full retry envelope. Logged here with job context, so the
          // generic `failed` listener keeps quiet (markLogged).
          logger.error('Email permanently failed', {
            jobId: job.id,
            jobName: job.name,
            error: 'Permanent delivery failure',
          });
          throw markLogged(
            new UnrecoverableError('Permanent delivery failure')
          );
        }
        throw new Error('Email delivery failed');
      }
    },
    concurrency,
    { limiter }
  );

  worker?.on('failed', (job, err) => {
    const report = deps?.onFinalFailure;
    if (!job || !report) return;
    const permanent = err.name === 'UnrecoverableError';
    if (!permanent && job.attemptsMade < (job.opts.attempts ?? 1)) return;
    // A code or sign-in letter names its owner inside, so it carries no address here.
    const { to, template, bulk } = job.data as Partial<EmailJob>;
    try {
      report({
        template: template ?? job.name,
        bulk: !!bulk,
        to: to ?? '',
        reason: permanent ? 'permanent' : 'exhausted',
      });
    } catch (error) {
      logger.error('Mail failure report failed', { error: String(error) });
    }
  });

  if (worker) {
    logger.info(
      `Email worker started (concurrency: ${concurrency}, rate: ${limiter.max}/${limiter.duration}ms)`
    );
  }
}
