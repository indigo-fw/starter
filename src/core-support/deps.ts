/**
 * core-support dependency injection.
 *
 * The chat module needs project-specific capabilities that differ between projects.
 * Call `setSupportDeps()` once at startup to provide them.
 *
 * After this, the only hard project-layer import is `@/server/trpc`
 * (the one true framework convention).
 */
import {
  type TicketMailBinding,
  setTicketMailCheck,
} from '@/core/lib/email/deps';

export interface EscalationResult {
  messageId?: string;
  ticketId: string;
  /** True when the ticket and session link committed together. */
  linked?: boolean;
  replayed?: boolean;
  /** Native creation reads the committed transcript while holding the chat lock. */
  committedPreview?: string;
}

export interface UserInfo {
  id: string;
  name: string | null;
  email: string;
}

export interface SupportDeps {
  /** Offer ticket creation directly after saving a message, without a provider or socket roundtrip. */
  humanOnly?: boolean;
  /** Optional deterministic ID and matching source. Never authorizes access by itself. */
  legacyTicketKey?: (
    numericId: string
  ) => { id: string; source: string } | null;
  /**
   * Create a support ticket from an escalated chat session.
   * Returns null if the project doesn't support tickets.
   */
  createTicketFromChat: (params: {
    userId: string;
    orgId: string;
    subject: string;
    chatSessionId: string;
    /** Call inside the ticket transaction after acquiring the owner's write fence. */
    authorize: (tx: import('@/server/db').DrizzleDBOrTx) => Promise<void>;
    transcript: string;
  }) => Promise<EscalationResult | null>;

  /**
   * Resolve the active organization ID for a user.
   */
  resolveOrgId: (activeOrgId: string | null, userId: string) => Promise<string>;

  /**
   * Send a notification to a specific user.
   */
  sendNotification: (params: {
    userId: string;
    title: string;
    body: string;
    actionUrl?: string;
  }) => void;

  /**
   * Send a notification to all members of an organization.
   */
  sendOrgNotification: (
    orgId: string,
    params: {
      title: string;
      body: string;
      actionUrl?: string;
    }
  ) => void;

  /**
   * Broadcast a real-time event to a WebSocket channel.
   * Fire-and-forget — implementations should not throw.
   */
  broadcastEvent: (
    channel: string,
    type: string,
    payload: Record<string, unknown>
  ) => void;

  /**
   * Look up user info by IDs (for admin list enrichment).
   * Returns a map of userId → { id, name, email }.
   */
  lookupUsers: (userIds: string[]) => Promise<Map<string, UserInfo>>;

  /**
   * Call AI with conversation history. Returns assistant response text, or null if unavailable.
   * The implementation chooses the provider, model, and system prompt.
   */
  callAI: (
    messages: { role: string; body: string }[]
  ) => Promise<string | null>;

  /**
   * Enqueue a template email (same shape as the other modules' deps).
   * `locale` picks the template language; implementations default to 'en'.
   */
  enqueueTemplateEmail: (
    to: string | string[],
    template: string,
    data: Record<string, string>,
    locale: string,
    ticket: TicketMailBinding
  ) => Promise<void>;

  /**
   * Optional: tell the team somewhere else than by mail, for example in a chat room.
   * Called next to the staff mail. `messageId` identifies the message across retries.
   */
  announceToStaff?: (params: {
    kind: 'ticket' | 'reply';
    ticketId: string;
    messageId: string;
    subject: string;
    body: string;
    customerEmail: string;
    ticketUrl: string;
  }) => Promise<void>;

  /**
   * The inbox that receives staff-facing ticket emails (new ticket, customer
   * reply). `null` disables staff emails — in-app notifications still fire.
   * Read it from site settings (`company.support_email`) so operators can
   * change it without a deploy.
   */
  getSupportEmail: () => Promise<string | null>;
}

// Next startup and route bundles load separate copies in the same process.
const runtime = globalThis as typeof globalThis & {
  __indigoSupportDeps?: SupportDeps;
};

export function setSupportDeps(deps: SupportDeps): void {
  runtime.__indigoSupportDeps = deps;
  setTicketMailCheck(async (...args) =>
    (await import('./lib/ticket-mail-delivery')).ticketMailAllowed(...args)
  );
}

export function getSupportDeps(): SupportDeps {
  if (!runtime.__indigoSupportDeps) {
    throw new Error(
      'Support dependencies not configured. Call setSupportDeps() at startup — see src/core-support/deps.ts'
    );
  }
  return runtime.__indigoSupportDeps;
}
