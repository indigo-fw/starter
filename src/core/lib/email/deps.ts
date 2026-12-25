/**
 * Email dependency injection — separate file to avoid circular imports.
 */
import type { EmailBranding } from './template';

export interface EmailSendOptions {
  to: string | string[];
  subject: string;
  html: string;
  /** Override FROM address for this email (default: FROM_EMAIL env var) */
  from?: string;
  cc?: string | string[];
  bcc?: string | string[];
  replyTo?: string;
  /** Extra message headers (e.g. RFC 8058 `List-Unsubscribe`) — pass through to the provider. */
  headers?: Record<string, string>;
  /** Mail on an opt-out channel, for a sender that routes it separately. */
  bulk?: boolean;
}

export interface EmailFailure {
  /** Template name, or the job name for mail without one. */
  template: string;
  bulk: boolean;
  to: string;
  /** `permanent`: refused for good. `exhausted`: every retry failed. */
  reason: 'permanent' | 'exhausted';
}

export interface EmailRetryPolicy {
  attempts: number;
  backoff: { type: 'exponential' | 'fixed'; delay: number };
}

export interface EmailDeps {
  /** Optional additional bulk consent. Return a stable consent revision, or null to suppress. */
  bulkConsentRevision?: (input: {
    userId: string;
    email: string;
    registrationId: string | null;
    channel: string;
    preferences: Readonly<Record<string, unknown>>;
  }) => string | null;
  /** Resolve email branding (may hit DB). Core caches internally if needed. */
  getBranding: () => Promise<EmailBranding>;
  /** Optional: check DB for template override before falling back to file */
  getTemplateOverride?: (
    template: string,
    locale: string
  ) => Promise<{ subject: string; html: string } | null>;
  /** Directory containing email templates (default: process.cwd() + '/emails') */
  templatesDir?: string;
  /**
   * Optional: custom email sender (e.g. Resend, Postmark, SendGrid API).
   * If not provided, core uses SMTP via nodemailer.
   */
  sendEmail?: (options: EmailSendOptions) => Promise<void>;
  /**
   * Optional: whether this installation may write to the address. Asked right before
   * each dispatch. A copy with real customer data answers no for everyone but testers.
   */
  mayContact?: (address: string) => boolean;
  /** Optional: a mail that will not be tried again. Must not send mail itself. */
  onFinalFailure?: (failure: EmailFailure) => void;
  /** Optional: override queue rate limiter (default: { max: 5, duration: 60_000 }) */
  rateLimiter?: { max: number; duration: number };
  /** Optional: override worker concurrency (default: 5) */
  concurrency?: number;
  /** Optional: override retry policy (default: 6 attempts, exponential backoff starting at 5min) */
  retryPolicy?: EmailRetryPolicy;
  /** Optional: retry policy of bulk mail (default: retryPolicy) */
  bulkRetryPolicy?: EmailRetryPolicy;
  /**
   * Optional: extra layout variables injected into the email layout alongside branding.
   * Use for custom placeholders like {{YEAR}}, {{UNSUBSCRIBE_URL}}, etc.
   */
  extraLayoutVars?: Record<string, string> | (() => Record<string, string>);
}

// Process-global, like the other registries: the custom server, Next.js
// instrumentation and each route bundle load their own instance of this
// module, and mail rendered in a route bundle must still find the deps that
// startup registered.
const DEPS_KEY = Symbol.for('indigo.email.deps');
type DepsHolder = { [DEPS_KEY]?: EmailDeps | null };
const holder = globalThis as unknown as DepsHolder;

export function setEmailDeps(deps: EmailDeps): void {
  holder[DEPS_KEY] = deps;
}

export function getEmailDeps(): EmailDeps {
  const deps = holder[DEPS_KEY];
  if (!deps) {
    throw new Error(
      'Email deps not configured. Call setEmailDeps() during server startup ' +
        '(e.g. in src/config/deps/email-deps.ts).'
    );
  }
  return deps;
}

type OwnerNoticeCheck = (
  org: string,
  template: string,
  revision: string,
  vars: Readonly<Record<string, string>>
) => Promise<boolean>;
const OWNER_CHECK = Symbol.for('indigo.email.ownerNotice');
const checks = globalThis as typeof globalThis & {
  [OWNER_CHECK]?: OwnerNoticeCheck;
};
/** Installed by subscriptions. Queued owner notices cannot outlive an uninstalled module. */
export function setOwnerNoticeCheck(check: OwnerNoticeCheck) {
  checks[OWNER_CHECK] = check;
}
export function ownerNoticeCurrent(
  org: string,
  template: string,
  revision: string,
  vars: Readonly<Record<string, string>>
) {
  return checks[OWNER_CHECK]?.(org, template, revision, vars) ?? false;
}

export type TicketMailBinding = {
  ticketId: string;
  messageId: string;
  customerId: string;
  organizationId: string;
};
export type TicketMailCheck = (
  binding: TicketMailBinding,
  to: string,
  template: string,
  vars: Readonly<Record<string, string>>,
  locale: string
) => Promise<boolean>;
const TICKET_CHECK = Symbol.for('indigo.email.ticketNotice');
const tickets = globalThis as typeof globalThis & {
  [TICKET_CHECK]?: TicketMailCheck;
};
export function setTicketMailCheck(check: TicketMailCheck) {
  tickets[TICKET_CHECK] = check;
}
export function ticketMailCurrent(...args: Parameters<TicketMailCheck>) {
  return tickets[TICKET_CHECK]?.(...args) ?? false;
}
