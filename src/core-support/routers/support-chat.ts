import { TRPCError } from '@trpc/server';
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import { z } from 'zod';

import { getSupportDeps } from '@/core-support/deps';
import {
  assertChatCurrent,
  chatAttempt,
} from '@/core-support/lib/chat-attempt';
import { chatTranscript } from '@/core-support/lib/chat-transcript';
import { notifyStaffNewTicket } from '@/core-support/lib/email-notifications';
import { activeSupportBrowser } from '@/core-support/lib/follow-ups';
import {
  lockAppealStatus,
  verifySupportBrowser,
} from '@/core-support/lib/form-receipt';
import { supportStaff } from '@/core-support/lib/staff-assignment';
import { resolveWidgetReply } from '@/core-support/lib/widget-response';
import {
  saasSupportChatMessages,
  saasSupportChatSessions,
} from '@/core-support/schema/support-chat';
import { paginatedResult, parsePagination } from '@/core/crud/admin-crud';
import { MAX_PAGE } from '@/core/crud/router-schemas';
import {
  lockUserWriteFence,
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { getClientIp } from '@/core/lib/api/client-ip';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import { createLogger } from '@/core/lib/infra/logger';
import { checkRateLimit } from '@/core/lib/infra/rate-limit';
import { getRequestRedis } from '@/core/lib/infra/redis';
import type { DrizzleDBOrTx, DbClient as SupportDatabase } from '@/server/db';
import {
  createTRPCRouter,
  publicProcedure,
  sectionProcedure,
} from '@/server/trpc';

const logger = createLogger('support-chat');

function ownerScope(userId: string | undefined) {
  return userId
    ? and(
        eq(saasSupportChatSessions.userId, userId),
        userWritableCondition(userId)
      )
    : and(
        isNull(saasSupportChatSessions.userId),
        isNull(saasSupportChatSessions.ticketId)
      );
}

function sameOwner(
  session: { userId: string | null; ticketId: string | null },
  userId: string | undefined
) {
  return (
    session.userId === (userId ?? null) &&
    (!!userId || session.ticketId === null)
  );
}

/** Stricter rate limit for chat messages: 20 per minute per IP */
const CHAT_RATE_LIMIT = { windowMs: 60_000, maxRequests: 20 };

async function applyChatRateLimit(headers: Headers): Promise<void> {
  const redis = getRequestRedis();
  const ip = getClientIp(headers);
  const result = await checkRateLimit(
    redis,
    `rl:supportChat:${ip}`,
    CHAT_RATE_LIMIT
  );
  if (!result.allowed) {
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: `Too many messages. Try again in ${Math.ceil(result.retryAfterMs / 1000)}s`,
    });
  }
}

/** Prefixes the email preview so staff see the ticket's origin without a dedicated template. */
const ESCALATION_HINT = '[Escalated from support chat]';

/**
 * Staff email for a ticket created by chat escalation — the same
 * `support-ticket-new` mail `support.create` sends, otherwise an escalated chat
 * sits unseen until someone opens the admin. The transcript is already the
 * ticket's first message (`deps.createTicketFromChat`), so previewing it adds
 * nothing the ticket page does not show.
 *
 * Deliberately not subject to `support.create`'s 10/h per-user cap: escalation
 * is gated by the chat flow (AI `[ESCALATE]` or the message cap) and yields at
 * most one ticket per session, so the cap could only block a legitimate
 * hand-off. Never throws — mail must not fail the escalation.
 */
async function notifyStaffEscalatedTicket(params: {
  ticketId: string;
  userId: string;
  messageId: string;
  organizationId: string;
  subject: string;
  transcript: string;
}): Promise<void> {
  try {
    const users = await getSupportDeps().lookupUsers([params.userId]);
    const customer = users.get(params.userId);
    if (!customer) {
      logger.warn('Escalation customer not found; staff email skipped', {
        ticketId: params.ticketId,
        userId: params.userId,
      });
      return;
    }
    await notifyStaffNewTicket({
      ticketId: params.ticketId,
      messageId: params.messageId,
      organizationId: params.organizationId,
      customerId: params.userId,
      subject: params.subject,
      // `createTicketFromChat` has no priority input; chat tickets open at the default.
      priority: 'normal',
      body: `${ESCALATION_HINT} ${params.transcript}`,
      customer: { name: customer.name, email: customer.email, lang: null },
    });
  } catch (err) {
    logger.error('Failed to send staff email for escalated chat', {
      ticketId: params.ticketId,
      error: String(err),
    });
  }
}

/** Fire-and-forget WS broadcast via injected deps */
function broadcastSupportChatEvent(
  sessionId: string,
  type: 'chat_message' | 'chat_status'
): void {
  try {
    // Channel subscribers receive only invalidations. Reading content requires the visitor credential.
    getSupportDeps().broadcastEvent(`supportChat:${sessionId}`, type, {
      sessionId,
      type,
    });
  } catch {
    // deps not ready or broadcast failed — fire-and-forget
  }
}

const chat = saasSupportChatSessions;
// Match ticket escalation lock order. Erasure blocks writes before it removes chats.
async function lockStaffChat(tx: DrizzleDBOrTx, sessionId: string) {
  const [owner] = await tx
    .select({ userId: chat.userId })
    .from(chat)
    .where(eq(chat.id, sessionId))
    .limit(1);
  if (!owner)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
  if (owner.userId) await lockUserWriteFence(tx, owner.userId);
  const [current] = await tx
    .select()
    .from(chat)
    .where(eq(chat.id, sessionId))
    .limit(1)
    .for('update');
  if (!current || current.userId !== owner.userId)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
  return current;
}
const emailRequested = sql<boolean>`coalesce(${chat.userId} is null and ${chat.ticketId} is null and ${chat.email} is not null and ${chat.metadata}->'followUpConfirmed' = 'true'::jsonb,false)`;
const staffFields = {
  id: chat.id,
  userId: chat.userId,
  status: chat.status,
  subject: chat.subject,
  ticketId: chat.ticketId,
  createdAt: chat.createdAt,
  email: sql<
    string | null
  >`case when ${chat.userId} is not null or ${emailRequested} then ${chat.email} end`,
  emailRequested,
};
const supportChatAdminProcedure = sectionProcedure('support')
  .meta({ mcp: false })
  .use(async ({ ctx, type, next }) => {
    if (!(await activeSupportBrowser(ctx.db, ctx)))
      throw new TRPCError({ code: 'FORBIDDEN' });
    const result = await next();
    if (
      type === 'query' &&
      result.ok &&
      !(await activeSupportBrowser(ctx.db, ctx))
    )
      throw new TRPCError({ code: 'FORBIDDEN' });
    return result;
  });

const pageSize = 200;
const boundary = z.string().uuid().optional();

// Resolve the boundary inside this chat so timestamps keep database precision.
// A missing or foreign message must never restart at the newest page.
async function messagePage(
  db: SupportDatabase,
  sessionId: string,
  before?: string
) {
  const m = saasSupportChatMessages;
  const rows = await db
    .select({
      id: m.id,
      role: m.role,
      body: m.body,
      createdAt: m.createdAt,
    })
    .from(m)
    .where(
      and(
        eq(m.sessionId, sessionId),
        before
          ? sql`(${m.createdAt},${m.id}) < (
      SELECT b.created_at,b.id FROM ${m} b
      WHERE b.session_id=${sessionId} AND b.id=${before}
    )`
          : undefined
      )
    )
    .orderBy(desc(m.createdAt), desc(m.id))
    .limit(pageSize + 1);
  const messages = rows.slice(0, pageSize).reverse();
  return { messages, hasEarlier: rows.length > pageSize };
}

const sessionInput = z.object({
  sessionId: z.string().uuid(),
  visitorId: z.string().min(1).max(100),
});
const seenChat = z.strictObject({
  status: z.string().min(1).max(30),
  latest: z.string().uuid().nullable(),
  ticketId: z.string().min(1).max(200).nullable(),
  emailRequested: z.boolean(),
});
const historyInput = sessionInput.extend({
  before: boundary,
  memberOnly: z.literal(true).optional(),
});
async function readSession(
  db: SupportDatabase,
  userId: string | undefined,
  input: z.infer<typeof historyInput>
) {
  if (input.memberOnly && !userId)
    throw new TRPCError({ code: 'UNAUTHORIZED' });
  const [session] = await db
    .select({
      id: chat.id,
      userId: chat.userId,
      status: chat.status,
      ticketId: chat.ticketId,
      emailRequested,
    })
    .from(saasSupportChatSessions)
    .where(
      and(
        eq(saasSupportChatSessions.id, input.sessionId),
        ownerScope(userId),
        eq(saasSupportChatSessions.visitorId, input.visitorId)
      )
    )
    .limit(1);

  if (!session || !sameOwner(session, userId)) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Session not found',
    });
  }

  const page = await messagePage(db, input.sessionId, input.before);

  return {
    id: session.id,
    status: session.status,
    emailCaptured: session.emailRequested === true,
    ticketId: session.ticketId,
    ...page,
  };
}
type ChatContext = Pick<
  import('@/server/trpc').Context,
  'headers' | 'session' | 'activeOrganizationId' | 'db'
>;

// Ticket appeals have a separate path. Live chat requires the current unrestricted browser.
const widgetProcedure = publicProcedure
  .meta({ mcp: false })
  .use(({ ctx, next }) => {
    const auth = ctx.session;
    if (
      ctx.headers.has('authorization') ||
      ctx.headers.has('x-api-key') ||
      (auth &&
        (!auth.session?.id ||
          isImpersonation(auth.session) ||
          ('banned' in auth.user && auth.user.banned === true)))
    )
      throw new TRPCError({ code: 'FORBIDDEN' });
    return next();
  });
async function verifyWidget(tx: DrizzleDBOrTx, ctx: ChatContext) {
  if (!ctx.session) return;
  if (await lockAppealStatus(tx, ctx.session.user.id))
    throw new TRPCError({ code: 'FORBIDDEN' });
  await verifySupportBrowser(tx, {
    headers: ctx.headers,
    session: ctx.session,
    activeOrganizationId: ctx.activeOrganizationId,
  });
}
function readWidget(ctx: ChatContext, input: z.infer<typeof historyInput>) {
  if (!ctx.session) return readSession(ctx.db, undefined, input);
  const userId = ctx.session.user.id;
  return ctx.db.transaction(async (tx) => {
    // Preserve the same unavailable response for foreign, missing and erased chats.
    const result = await readSession(tx, userId, input);
    await verifyWidget(tx, ctx);
    return result;
  });
}
export const supportChatRouter = createTRPCRouter({
  // ─── Public procedures ──────────────────────────────────────────────────────

  /** Start or resume a chat session */
  startSession: widgetProcedure
    .input(
      z.object({
        visitorId: z.string().min(1).max(100),
        email: z.string().email().max(255).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session?.user.id;
      return ctx.db.transaction(async (tx) => {
        if (userId) await lockUserWriteFence(tx, userId);
        await verifyWidget(tx, ctx);
        // Lock even when no session exists yet. The next statement observes the winning insert.
        const key = JSON.stringify([
          'support-chat-open',
          userId ?? null,
          input.visitorId,
        ]);
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`
        );
        const [existing] = await tx
          .select({
            id: saasSupportChatSessions.id,
            userId: saasSupportChatSessions.userId,
            status: saasSupportChatSessions.status,
            ticketId: saasSupportChatSessions.ticketId,
            emailCaptured: sql<boolean>`coalesce(${saasSupportChatSessions.metadata}->'followUpConfirmed' = 'true'::jsonb AND ${saasSupportChatSessions.email} IS NOT NULL,false)`,
          })
          .from(saasSupportChatSessions)
          .where(
            and(
              ownerScope(userId),
              eq(saasSupportChatSessions.visitorId, input.visitorId),
              ne(saasSupportChatSessions.status, 'closed')
            )
          )
          .orderBy(desc(saasSupportChatSessions.createdAt))
          .limit(1)
          .for('share');

        if (existing && sameOwner(existing, userId)) {
          // Resume: return existing session + messages
          const page = await messagePage(tx, existing.id);

          return {
            id: existing.id,
            status: existing.status,
            ticketId: existing.ticketId,
            visitor: existing.userId === null,
            emailCaptured:
              existing.userId === null && existing.emailCaptured === true,
            ...page,
            resumed: true,
          };
        }

        const sessionId = crypto.randomUUID();
        await tx.insert(saasSupportChatSessions).values({
          id: sessionId,
          visitorId: input.visitorId,
          userId: userId ?? null,
          email: input.email ?? null,
          status: 'ai_active',
        });

        return {
          id: sessionId,
          status: 'ai_active' as const,
          messages: [],
          hasEarlier: false,
          resumed: false,
          visitor: !userId,
          emailCaptured: false,
        };
      });
    }),

  /** Send a message and get AI response */
  sendMessage: widgetProcedure
    .input(
      z.object({
        sessionId: z.string().uuid(),
        visitorId: z.string().min(1).max(100),
        body: z.string().min(1).max(2000),
        requestId: z.string().uuid().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // Chat-specific rate limit (20/min per IP, on top of global 100/min)
      await applyChatRateLimit(ctx.headers);

      const { session, userMsgId, replay } = await ctx.db.transaction(
        async (tx) => {
          if (ctx.session?.user.id)
            await lockUserWriteFence(tx, ctx.session.user.id);
          await verifyWidget(tx, ctx);
          // Verify session ownership
          const [session] = await tx
            .select()
            .from(saasSupportChatSessions)
            .where(
              and(
                eq(saasSupportChatSessions.id, input.sessionId),
                ownerScope(ctx.session?.user.id),
                eq(saasSupportChatSessions.visitorId, input.visitorId)
              )
            )
            .limit(1)
            .for('update');

          if (!session || !sameOwner(session, ctx.session?.user.id)) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Chat session not found',
            });
          }

          const attempt = await chatAttempt(
            tx,
            session,
            {
              role: 'user',
              id: ctx.session?.user.id ?? null,
              site: ctx.site?.id ?? null,
            },
            input
          );
          if (attempt.replay)
            return { session, userMsgId: attempt.id, replay: true };
          if (session.ticketId)
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'Continue in the support ticket',
            });
          if (session.status === 'closed') {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Chat session is closed',
            });
          }

          // Store user message
          const userMsgId = attempt.id;
          await tx.insert(saasSupportChatMessages).values({
            id: userMsgId,
            metadata: attempt.metadata,
            sessionId: input.sessionId,
            role: 'user',
            body: input.body,
            createdAt: sql`clock_timestamp()`,
          });

          if (session.status === 'ai_active' && getSupportDeps().humanOnly) {
            await tx
              .update(saasSupportChatSessions)
              .set({ status: 'escalated' })
              .where(eq(saasSupportChatSessions.id, input.sessionId));
            return {
              session: { ...session, status: 'escalated' },
              userMsgId,
            };
          }
          return { session, userMsgId };
        }
      );
      if (replay) return { userMessageId: userMsgId, status: session.status };
      // Broadcast user message via WS (for admin monitoring)
      broadcastSupportChatEvent(input.sessionId, 'chat_message');

      // Skip AI for sessions already handled by human (agent or escalated)
      if (session.status === 'agent_active' || session.status === 'escalated') {
        if (session.status === 'escalated')
          broadcastSupportChatEvent(input.sessionId, 'chat_status');
        return { userMessageId: userMsgId, status: session.status };
      }

      // Fire-and-forget: process AI response asynchronously so the HTTP response
      // returns immediately. WebSocket signals the widget to refresh.
      resolveWidgetReply(ctx.db, input.sessionId, userMsgId, (messages) =>
        getSupportDeps().callAI(messages)
      )
        .then((result) => {
          if (!result) return;
          broadcastSupportChatEvent(input.sessionId, 'chat_message');
          if (result.escalated)
            broadcastSupportChatEvent(input.sessionId, 'chat_status');
        })
        .catch((err) => {
          logger.error('AI response processing failed', {
            error: String(err),
            sessionId: input.sessionId,
          });
        });

      return { userMessageId: userMsgId };
    }),

  /** Get session with messages (visitor-scoped) */
  getSession: widgetProcedure
    .input(sessionInput)
    .query(({ ctx, input }) => readWidget(ctx, input)),
  // POST keeps the visitor credential out of URLs, caches and access logs.
  refreshSession: widgetProcedure
    .input(historyInput)
    .mutation(({ ctx, input }) => readWidget(ctx, input)),

  /** Escalate chat — authenticated users get a ticket, anonymous users provide email for follow-up */
  escalate: widgetProcedure
    .input(
      z.object({
        sessionId: z.string().uuid(),
        visitorId: z.string().min(1).max(100),
        email: z.string().email().max(255).optional(),
        subject: z.string().max(255).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const deps = getSupportDeps();
      const authenticatedUser = ctx.session?.user;
      const [session] = await ctx.db
        .select()
        .from(saasSupportChatSessions)
        .where(
          and(
            eq(saasSupportChatSessions.id, input.sessionId),
            ownerScope(ctx.session?.user.id),
            eq(saasSupportChatSessions.visitorId, input.visitorId)
          )
        )
        .limit(1);

      if (!session || !sameOwner(session, ctx.session?.user.id)) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Session not found',
        });
      }

      if (authenticatedUser)
        await ctx.db.transaction((tx) => verifyWidget(tx, ctx));
      if (session.ticketId) {
        return { ticketId: session.ticketId, emailCaptured: false };
      }

      if (session.status === 'closed')
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Chat session is closed',
        });

      const subject =
        input.subject || session.subject || 'Chat support request';

      // ── Authenticated user: create ticket via injected deps ──────────────
      if (authenticatedUser) {
        const userId = authenticatedUser.id;
        const orgId = await deps.resolveOrgId(
          (ctx as unknown as { activeOrganizationId?: string })
            .activeOrganizationId ?? null,
          userId
        );

        const transcript = await chatTranscript(ctx.db, input.sessionId);
        const result = await deps.createTicketFromChat({
          userId,
          orgId,
          subject,
          chatSessionId: input.sessionId,
          authorize: (tx) => verifyWidget(tx, ctx),
          transcript,
        });

        const ticketId = result?.ticketId ?? null;

        if (result?.replayed) return { ticketId, emailCaptured: false };
        if (!result?.linked)
          await ctx.db
            .update(saasSupportChatSessions)
            .set({ status: 'escalated', ticketId, subject })
            .where(eq(saasSupportChatSessions.id, input.sessionId));

        if (ticketId && result?.messageId) {
          void notifyStaffEscalatedTicket({
            ticketId,
            messageId: result.messageId,
            organizationId: orgId,
            userId,
            subject,
            transcript: result?.committedPreview ?? transcript,
          });
        }

        if (ticketId) {
          try {
            for (const staff of await supportStaff(ctx.db, userId)) {
              deps.sendNotification({
                userId: staff.id,
                title: 'Chat escalated to ticket',
                body: 'Open the ticket to review the conversation.',
                actionUrl: `/dashboard/settings/support/${ticketId}`,
              });
            }
          } catch {
            logger.warn('Staff notification failed for escalated chat', {
              ticketId,
            });
          }
        }

        broadcastSupportChatEvent(input.sessionId, 'chat_status');

        return { ticketId, emailCaptured: false };
      }

      // ── Anonymous user: capture email, escalate session (no ticket) ───────
      if (!input.email) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Email is required for anonymous escalation',
        });
      }

      const row = saasSupportChatSessions;
      const saved = await ctx.db
        .update(row)
        .set({
          status: 'escalated',
          email: input.email,
          subject,
          metadata: sql`coalesce(${row.metadata},'{}'::jsonb)||'{"followUpConfirmed":true}'::jsonb`,
        })
        .where(
          and(
            eq(row.id, input.sessionId),
            eq(row.visitorId, input.visitorId),
            ownerScope(undefined),
            or(eq(row.status, 'ai_active'), eq(row.status, 'escalated')),
            sql`coalesce(${row.metadata}->'followUpConfirmed','false'::jsonb)='false'::jsonb`
          )
        )
        .returning({ id: row.id });
      if (!saved.length) {
        // A lost response can be retried, but cannot replace a confirmed address or reopen a session.
        const [same] = await ctx.db
          .select({ id: row.id })
          .from(row)
          .where(
            and(
              eq(row.id, input.sessionId),
              eq(row.visitorId, input.visitorId),
              ownerScope(undefined),
              eq(row.status, 'escalated'),
              eq(row.email, input.email),
              sql`${row.metadata}->'followUpConfirmed'='true'::jsonb`
            )
          )
          .limit(1);
        if (!same)
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Support request changed',
          });
      } else {
        broadcastSupportChatEvent(input.sessionId, 'chat_status');
      }

      return { ticketId: null, emailCaptured: true };
    }),

  /** Store email on an existing chat session (for pre-escalation capture) */
  setEmail: widgetProcedure
    .input(
      z.object({
        sessionId: z.string().uuid(),
        visitorId: z.string().min(1).max(100),
        email: z.string().email().max(255),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const [session] = await ctx.db
        .select({
          id: saasSupportChatSessions.id,
          userId: saasSupportChatSessions.userId,
          ticketId: saasSupportChatSessions.ticketId,
        })
        .from(saasSupportChatSessions)
        .where(
          and(
            eq(saasSupportChatSessions.id, input.sessionId),
            ownerScope(ctx.session?.user.id),
            eq(saasSupportChatSessions.visitorId, input.visitorId)
          )
        )
        .limit(1);

      if (!session || !sameOwner(session, ctx.session?.user.id)) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Session not found',
        });
      }

      const row = saasSupportChatSessions;
      const save = async (tx: SupportDatabase) =>
        tx
          .update(row)
          .set({ email: input.email })
          .where(
            and(
              eq(row.id, input.sessionId),
              ownerScope(ctx.session?.user.id),
              eq(row.visitorId, input.visitorId),
              isNull(row.ticketId),
              ne(row.status, 'closed'),
              sql`coalesce(${row.metadata}->'followUpConfirmed','false'::jsonb)='false'::jsonb`
            )
          )
          .returning({ id: row.id });
      const [saved] = await (session.userId
        ? withUserWrite(ctx.db, session.userId, async (tx) => {
            await verifyWidget(tx, ctx);
            return save(tx);
          })
        : save(ctx.db));
      if (!saved)
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Support request changed',
        });

      return { success: true };
    }),

  /** Close a chat session (visitor-scoped) */
  close: widgetProcedure
    .input(
      z.object({
        sessionId: z.string().uuid(),
        visitorId: z.string().min(1).max(100),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const [session] = await ctx.db
        .select({
          id: saasSupportChatSessions.id,
          userId: saasSupportChatSessions.userId,
          ticketId: saasSupportChatSessions.ticketId,
        })
        .from(saasSupportChatSessions)
        .where(
          and(
            eq(saasSupportChatSessions.id, input.sessionId),
            ownerScope(ctx.session?.user.id),
            eq(saasSupportChatSessions.visitorId, input.visitorId)
          )
        )
        .limit(1);

      if (!session || !sameOwner(session, ctx.session?.user.id)) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Session not found',
        });
      }

      const close = async (tx: SupportDatabase) =>
        tx
          .update(chat)
          .set({ status: 'closed', closedAt: new Date() })
          .where(
            and(
              eq(chat.id, input.sessionId),
              ownerScope(ctx.session?.user.id),
              eq(chat.visitorId, input.visitorId),
              ne(chat.status, 'closed')
            )
          )
          .returning({ id: chat.id });
      const [closed] = await (session.userId
        ? withUserWrite(ctx.db, session.userId, async (tx) => {
            await verifyWidget(tx, ctx);
            return close(tx);
          })
        : close(ctx.db));
      if (!closed) return { success: true };

      broadcastSupportChatEvent(input.sessionId, 'chat_status');

      return { success: true };
    }),

  // ─── Admin procedures ───────────────────────────────────────────────────────

  /** List active chat sessions */
  adminList: supportChatAdminProcedure
    .input(
      z.object({
        refresh: z.uuidv4().optional(),
        status: z
          .enum([
            'ai_active',
            'agent_active',
            'escalated',
            'closed',
            'follow_up',
          ])
          .optional(),
        page: z.number().int().min(1).max(MAX_PAGE).default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
      })
    )
    .query(async ({ ctx, input }) => {
      const deps = getSupportDeps();
      const { page, pageSize, offset } = parsePagination(input);

      const conditions = [userWritableCondition(sql`${chat.userId}`)];
      if (input.status === 'follow_up') {
        conditions.push(emailRequested, ne(chat.status, 'closed'));
      } else if (input.status) {
        conditions.push(eq(saasSupportChatSessions.status, input.status));
      } else {
        // Default: show non-closed sessions
        conditions.push(ne(saasSupportChatSessions.status, 'closed'));
      }

      const where = and(...conditions);

      const [items, [countRow]] = await Promise.all([
        ctx.db
          .select(staffFields)
          .from(saasSupportChatSessions)
          .where(where)
          .orderBy(desc(chat.createdAt), desc(chat.id))
          .offset(offset)
          .limit(pageSize),
        ctx.db
          .select({ count: count() })
          .from(saasSupportChatSessions)
          .where(where),
      ]);

      // Enrich with user info via injected lookup
      const userIds = [
        ...new Set(items.map((i) => i.userId).filter(Boolean) as string[]),
      ];
      const userMap =
        userIds.length > 0 ? await deps.lookupUsers(userIds) : new Map();

      // Batch fetch last message for each session (single query instead of N+1)
      const sessionIds = items.map((i) => i.id);
      const lastMessageMap: Record<
        string,
        { body: string; role: string; createdAt: Date }
      > = {};
      if (sessionIds.length > 0) {
        const msg = saasSupportChatMessages;
        const lastMsgRows = await ctx.db
          .selectDistinctOn([msg.sessionId], {
            sessionId: msg.sessionId,
            body: msg.body,
            role: msg.role,
            createdAt: msg.createdAt,
          })
          .from(msg)
          .where(inArray(msg.sessionId, sessionIds))
          .orderBy(asc(msg.sessionId), desc(msg.createdAt), desc(msg.id))
          .limit(sessionIds.length);
        for (const row of lastMsgRows) {
          if (row) {
            lastMessageMap[row.sessionId] = {
              body: row.body,
              role: row.role,
              createdAt: row.createdAt,
            };
          }
        }
      }

      const enriched = items.map((item) => {
        const lastMsg = lastMessageMap[item.id];
        const userInfo = item.userId ? userMap.get(item.userId) : undefined;
        return {
          ...item,
          userName: userInfo?.name ?? null,
          userEmail: userInfo?.email ?? null,
          lastMessage: lastMsg
            ? {
                body: lastMsg.body.slice(0, 100),
                role: lastMsg.role,
                createdAt: lastMsg.createdAt,
              }
            : null,
        };
      });

      return paginatedResult(enriched, countRow?.count ?? 0, page, pageSize);
    }),

  /** Read a bounded page of the staff transcript */
  adminGet: supportChatAdminProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        before: boundary,
        refresh: z.uuidv4().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const deps = getSupportDeps();

      const [session] = await ctx.db
        .select(staffFields)
        .from(saasSupportChatSessions)
        .where(
          and(eq(chat.id, input.id), userWritableCondition(sql`${chat.userId}`))
        )
        .limit(1);

      if (!session) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Session not found',
        });
      }

      const page = await messagePage(ctx.db, input.id, input.before);
      // Get user info via injected lookup
      let creator = null;
      if (session.userId) {
        const users = await deps.lookupUsers([session.userId]);
        const u = users.get(session.userId);
        creator = u ? { id: u.id, name: u.name, email: u.email } : null;
      }

      return {
        ...session,
        ...page,
        creator,
      };
    }),

  /** Admin sends a message in a chat session (takes over from AI) */
  adminReply: supportChatAdminProcedure
    .input(
      z.object({
        sessionId: z.string().uuid(),
        body: z.string().min(1).max(5000),
        seen: seenChat.optional(),
        requestId: z.string().uuid().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { session, messageId, replay } = await ctx.db.transaction(
        async (tx) => {
          if (!(await activeSupportBrowser(tx, ctx, true)))
            throw new TRPCError({ code: 'FORBIDDEN' });
          const session = await lockStaffChat(tx, input.sessionId);
          const attempt = await chatAttempt(
            tx,
            session,
            {
              role: 'agent',
              id: ctx.session.user.id,
              site: ctx.site?.id ?? null,
            },
            input
          );
          if (attempt.replay)
            return { session, messageId: attempt.id, replay: true };
          if (session.ticketId)
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'Continue in the support ticket',
            });
          if (session.status === 'closed') {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Session is closed',
            });
          }

          if (input.seen) await assertChatCurrent(tx, session.id, input.seen);
          const messageId = attempt.id;

          await tx.insert(saasSupportChatMessages).values({
            id: messageId,
            metadata: attempt.metadata,
            sessionId: input.sessionId,
            role: 'agent',
            body: input.body,
            createdAt: sql`clock_timestamp()`,
          });

          // Transition to agent_active if AI was handling
          if (
            session.status === 'ai_active' ||
            session.status === 'escalated'
          ) {
            await tx
              .update(saasSupportChatSessions)
              .set({ status: 'agent_active' })
              .where(eq(saasSupportChatSessions.id, input.sessionId));
          }

          return { session, messageId };
        }
      );
      if (replay) return { id: messageId };
      // Broadcast message to chat channel
      broadcastSupportChatEvent(input.sessionId, 'chat_message');

      broadcastSupportChatEvent(input.sessionId, 'chat_status');

      // Notify user if they have an account
      if (session.userId) {
        const deps = getSupportDeps();
        deps.sendNotification({
          userId: session.userId,
          title: 'New message from support',
          body: 'Open support chat in the browser you used to send your message.',
          actionUrl: `/account/support?chat=${input.sessionId}`,
        });
      }

      return { id: messageId };
    }),

  /** Admin closes a chat session */
  adminClose: supportChatAdminProcedure
    .input(
      z.object({ sessionId: z.string().uuid(), seen: seenChat.optional() })
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        if (!(await activeSupportBrowser(tx, ctx, true)))
          throw new TRPCError({ code: 'FORBIDDEN' });
        await lockStaffChat(tx, input.sessionId);
        if (input.seen)
          await assertChatCurrent(tx, input.sessionId, input.seen);
        const [updated] = await tx
          .update(chat)
          .set({ status: 'closed', closedAt: new Date() })
          .where(and(eq(chat.id, input.sessionId), ne(chat.status, 'closed')))
          .returning({ id: chat.id });
        if (!updated) throw new TRPCError({ code: 'NOT_FOUND' });
      });
      broadcastSupportChatEvent(input.sessionId, 'chat_status');

      return { success: true };
    }),

  /** Get chat stats (admin) */
  getStats: supportChatAdminProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db
      .select({
        status: saasSupportChatSessions.status,
        count: count(),
      })
      .from(saasSupportChatSessions)
      .where(userWritableCondition(sql`${chat.userId}`))
      .groupBy(saasSupportChatSessions.status);

    const stats: Record<string, number> = { total: 0 };
    for (const row of rows) {
      stats[row.status] = row.count;
      stats.total += row.count;
    }
    return stats;
  }),
});
