import {
  closeWaiting,
  closeWaitingTickets,
  countWaiting,
  waitingTickets,
} from '../lib/close-waiting';
import {
  activeSupportBrowser,
  canReadFollowUps,
  followUpChange,
  followUpRevision,
  setFollowUp,
} from '../lib/follow-ups';
import {
  findFormReceipt,
  lockAppealStatus,
  lockFormReceipt,
  verifyFormBrowser,
} from '../lib/form-receipt';
import {
  changeOutbound,
  listOutbound,
  outboundAvailable,
  outboundChange,
  outboundPage,
  outboundRecipient,
  readOutbound,
} from '../lib/outbound-drafts';
import { attachSupportFile, filesInstalled } from '../lib/private-files';
import {
  assertSeenTicket,
  customerReplyDelivered,
  replyReceipt,
  replyTime,
  sealReply,
  seenTicket,
  statusFields,
  supportStatus,
} from '../lib/reply-receipt';
import {
  activeAssignee,
  changeAssignee,
  supportStaff,
} from '../lib/staff-assignment';
import {
  changeStaffDraft,
  commitStaffReply,
  draftChange,
  lockTicket,
  readStaffDraft,
  staffReply,
} from '../lib/staff-drafts';
import { ticketHistory, ticketPage } from '../lib/ticket-history';
import { claimStaffEmail } from '../lib/ticket-notify';
import { lockMembership, selectedMembership } from '../lib/ticket-organization';
import {
  acknowledge,
  clearInbox,
  clearTeamInbox,
  inboxSummary,
  pendingRead,
  readsInstalled,
  recordUnread,
  teamInbox,
  teamUnread,
  ticketRead,
  unreadFor,
} from '../lib/ticket-reads';
import { searchTickets, ticketSearch } from '../lib/ticket-search';
import {
  insertTopic,
  readTopic,
  ticketTopic,
  topicsInstalled,
} from '../lib/ticket-topics';
import { matchesTicketViewer, ticketViewer } from '../lib/ticket-viewer';
import { ticketTopics } from '../lib/topic-contract';
import { enforceUnansweredReplyLimit } from '../lib/unanswered-limit';
import { TRPCError } from '@trpc/server';
import { and, count, desc, eq, notInArray, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import {
  type TicketEmailCustomer,
  notifyCustomerStaffReply,
  notifyStaffCustomerReply,
  notifyStaffNewTicket,
} from '@/core-support/lib/email-notifications';
import {
  saasTicketMessages,
  saasTickets,
} from '@/core-support/schema/support-tickets';
import { paginatedResult, parsePagination } from '@/core/crud/admin-crud';
import { MAX_PAGE } from '@/core/crud/router-schemas';
import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import { logAudit } from '@/core/lib/infra/audit';
import {
  type RateLimitConfig,
  checkRateLimit,
} from '@/core/lib/infra/rate-limit';
import { getRequestRedis } from '@/core/lib/infra/redis';
import {
  NotificationCategory,
  NotificationType,
} from '@/core/types/notifications';
import type { DrizzleDBOrTx, DbClient as SupportDatabase } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import {
  sendBulkNotification,
  sendNotification,
} from '@/server/lib/notifications';
import { resolveOrgId } from '@/server/lib/resolve-org';
import {
  type Context,
  appealProcedure,
  createTRPCRouter,
  protectedProcedure,
  sectionProcedure,
} from '@/server/trpc';

// ─── Abuse caps ─────────────────────────────────────────────────────────────

/** Per-user ticket creation cap. Fail-open when Redis is down (see `checkRateLimit`). */
const CREATE_RATE_LIMIT: RateLimitConfig = {
  windowMs: 60 * 60_000,
  maxRequests: 10,
};

export { UNANSWERED_REPLY_LIMIT } from '../lib/unanswered-limit';

type DbClient = Context['db'];

async function enforceCreateRateLimit(userId: string): Promise<void> {
  const result = await checkRateLimit(
    getRequestRedis(),
    `rl:support:create:${userId}`,
    CREATE_RATE_LIMIT
  );
  if (!result.allowed) {
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: `You have opened too many tickets recently. Try again in ${Math.ceil(result.retryAfterMs / 1000)}s`,
    });
  }
}

/**
 * A banned user may contest the ban, but only in ONE open ticket at a time.
 * `appealProcedure` lets them through the auth gate; without this cap the
 * 10/hour limit would be far too loose for someone with nothing left to lose.
 */
async function enforceBannedSingleTicket(
  db: SupportDatabase,
  userId: string
): Promise<void> {
  const [open] = await db
    .select({ count: count() })
    .from(saasTickets)
    .where(
      and(
        eq(saasTickets.userId, userId),
        notInArray(saasTickets.status, ['resolved', 'closed'])
      )
    )
    .limit(1);
  if ((open?.count ?? 0) > 0) {
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message:
        'You already have an open ticket. Please continue the conversation there.',
    });
  }
}

// ─── Notification helpers ───────────────────────────────────────────────────

async function loadCustomer(
  db: DbClient,
  userId: string
): Promise<TicketEmailCustomer | null> {
  const [row] = await db
    .select({ name: user.name, email: user.email, lang: user.lang })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return row ?? null;
}

/**
 * In-app notification for every staff member. Staff, not the customer's org:
 * org admins are usually the customer themselves, so an org broadcast told
 * support nothing and the person who opened the ticket everything.
 */
async function notifyStaffInApp(
  db: DbClient,
  customer: string,
  params: { title: string; body: string; actionUrl: string }
): Promise<void> {
  const staff = await supportStaff(db, customer);
  sendBulkNotification(
    staff.map((s) => s.id),
    {
      ...params,
      type: NotificationType.INFO,
      category: NotificationCategory.SYSTEM,
    }
  );
}

/** Better Auth's admin plugin adds `banned`; the tRPC session type does not surface it. */
function isBanned(sessionUser: object): boolean {
  return (sessionUser as { banned?: boolean | null }).banned === true;
}

/** Fire-and-forget WS broadcast (dynamic import to avoid static ws dependency) */
function broadcastTicketEvent(
  ticketId: string,
  type: string,
  payload: Record<string, unknown>
): void {
  // Include `type` in payload so useChannel callback can discriminate event types
  import('@/server/lib/ws')
    .then(({ broadcastToChannel }) =>
      broadcastToChannel(`support:${ticketId}`, type, { ...payload, type })
    )
    .catch(() => {
      /* WS not available */
    });
}

async function lockOwnTicket(
  db: SupportDatabase,
  actor: string,
  id: string,
  org: string,
  selected?: string | null
) {
  await lockMembership(db, actor, org, selected);
  const [ticket] = await db
    .select()
    .from(saasTickets)
    .where(
      and(
        eq(saasTickets.id, id),
        eq(saasTickets.userId, actor),
        eq(saasTickets.organizationId, org)
      )
    )
    .limit(1)
    .for('update');
  if (!ticket)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Ticket not found' });
  return ticket;
}

type CustomerContext = Pick<
  Context,
  'db' | 'headers' | 'activeOrganizationId' | 'site'
> & {
  session: {
    user: { id: string };
    session: NonNullable<Context['session']>['session'];
  };
};
async function customerOperation<T>(
  ctx: CustomerContext,
  organization: string,
  action: 'read' | 'write' | 'create' | 'feedback',
  run: (
    tx: DrizzleDBOrTx,
    browserKey: string | null,
    banned: boolean
  ) => Promise<T>,
  expected?: string
) {
  const identity = ctx.session;
  const mcp =
    !expected &&
    '__mcp' in identity &&
    identity.__mcp === true &&
    !identity.session?.id &&
    identity.session?.activeOrganizationId === ctx.activeOrganizationId &&
    ctx.headers.has('authorization');
  const checked = async (tx: DrizzleDBOrTx) => {
    const banned =
      action === 'create' || action === 'feedback'
        ? (await lockAppealStatus(tx, identity.user.id)) ||
          isBanned(identity.user)
        : false;
    if (action === 'feedback' && banned)
      throw new TRPCError({ code: 'FORBIDDEN' });
    const key = mcp
      ? null
      : await verifyFormBrowser(tx, ctx, organization, expected);
    const result = await run(tx, key, banned);
    if (!mcp) await verifyFormBrowser(tx, ctx, organization, expected);
    return result;
  };
  return action !== 'read'
    ? withUserWrite(ctx.db, identity.user.id, checked)
    : ctx.db.transaction(checked);
}
const browserKey = z.string().regex(/^[a-f0-9]{64}$/);
const supportAdminProcedure = sectionProcedure('support');

export const supportRouter = createTRPCRouter({
  topicAvailability: appealProcedure
    .meta({ mcp: false })
    .query(({ ctx }) => topicsInstalled(ctx.db)),
  fileAvailability: appealProcedure.query(({ ctx }) =>
    isBanned(ctx.session.user) ? false : filesInstalled(ctx.db)
  ),
  // ─── Customer-facing (org-scoped) ──────────────────────────────────────────
  //
  // Own-ticket procedures use `appealProcedure` so a BANNED user can still
  // contest the ban through support — the only channel left to them. The
  // abuse caps above (one open ticket, UNANSWERED_REPLY_LIMIT, 10/hour) are
  // what make that safe; every query still scopes by `ctx.session.user.id`.

  /** List user's tickets in active org */
  list: appealProcedure
    .input(
      z.object({
        viewer: ticketViewer.optional(),
        refresh: z.uuidv4().optional(),
        status: z
          .enum([
            'open',
            'awaiting_user',
            'awaiting_admin',
            'resolved',
            'closed',
          ])
          .optional(),
        page: z.number().int().min(1).max(MAX_PAGE).default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
      })
    )
    .query(async ({ ctx, input }) => {
      if (
        input.viewer &&
        !matchesTicketViewer(
          input.viewer,
          ctx.session.user.id,
          ctx.activeOrganizationId
        )
      )
        throw new TRPCError({ code: 'FORBIDDEN' });
      const orgId = await resolveOrgId(
        ctx.activeOrganizationId,
        ctx.session.user.id
      );
      const userId = ctx.session.user.id;
      return customerOperation(ctx, orgId, 'read', async (tx) => {
        await lockMembership(tx, userId, orgId, ctx.activeOrganizationId);
        const { page, pageSize, offset } = parsePagination(input);

        const conditions = [
          eq(saasTickets.organizationId, orgId),
          eq(
            saasTickets.organizationId,
            selectedMembership(userId, ctx.activeOrganizationId)
          ),
          eq(saasTickets.userId, userId),
        ];
        if (input.status) conditions.push(eq(saasTickets.status, input.status));

        const reads = await readsInstalled(tx);
        const topics = await topicsInstalled(tx);
        const where = and(...conditions);

        const [items, [countRow]] = await Promise.all([
          tx
            .select({
              id: saasTickets.id,
              hasUnread: reads ? unreadFor(false) : sql<boolean>`false`,
              subject: saasTickets.subject,
              topic: ticketTopic(topics),
              status: saasTickets.status,
              priority: saasTickets.priority,
              createdAt: saasTickets.createdAt,
              updatedAt: saasTickets.updatedAt,
            })
            .from(saasTickets)
            .where(where)
            .orderBy(desc(saasTickets.updatedAt), desc(saasTickets.id))
            .offset(offset)
            .limit(pageSize),
          tx.select({ count: count() }).from(saasTickets).where(where),
        ]);

        return {
          ...paginatedResult(items, countRow?.count ?? 0, page, pageSize),
          inbox: reads ? await inboxSummary(tx, userId, orgId) : null,
        };
      });
    }),

  unreadCount: appealProcedure
    .meta({ mcp: false })
    .input(
      z.strictObject({
        owner: z.string().min(1).max(200),
        organization: z.string().min(1).max(200).nullable(),
      })
    )
    .query(async ({ ctx, input }) => {
      const actor = ctx.session.user.id;
      if (
        input.owner !== actor ||
        input.organization !== (ctx.activeOrganizationId ?? null)
      )
        throw new TRPCError({ code: 'FORBIDDEN' });
      if (!(await readsInstalled(ctx.db))) return 0;
      const org = await resolveOrgId(ctx.activeOrganizationId, actor);
      return customerOperation(ctx, org, 'read', async (tx) => {
        await lockMembership(tx, actor, org, ctx.activeOrganizationId);
        return (await inboxSummary(tx, actor, org)).total;
      });
    }),

  markRead: appealProcedure
    .meta({ mcp: false })
    .input(ticketRead)
    .mutation(async ({ ctx, input }) => {
      const actor = ctx.session.user.id;
      const org = await resolveOrgId(ctx.activeOrganizationId, actor);
      return customerOperation(ctx, org, 'write', async (tx) => {
        await lockOwnTicket(
          tx,
          actor,
          input.ticketId,
          org,
          ctx.activeOrganizationId
        );
        return acknowledge(tx, input, false);
      });
    }),
  markAllRead: appealProcedure
    .meta({ mcp: false })
    .input(z.strictObject({ revision: z.string().regex(/^[a-f0-9]{64}$/) }))
    .mutation(async ({ ctx, input }) => {
      const actor = ctx.session.user.id;
      const org = await resolveOrgId(ctx.activeOrganizationId, actor);
      return customerOperation(ctx, org, 'write', async (tx) => {
        await lockMembership(tx, actor, org, ctx.activeOrganizationId);
        return clearInbox(tx, actor, org, input.revision);
      });
    }),
  adminMarkAllRead: supportAdminProcedure
    .meta({ mcp: false })
    .input(z.strictObject({ revision: z.string().regex(/^[0-9a-f]{64}$/) }))
    .mutation(({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        if (
          !(await canReadFollowUps(tx, ctx, true)) ||
          !(await readsInstalled(tx))
        )
          throw new TRPCError({ code: 'FORBIDDEN' });
        const changed = await clearTeamInbox(
          tx,
          ctx.session.user.id,
          input.revision
        );
        if (!changed) throw new TRPCError({ code: 'CONFLICT' });
        return { changed };
      })
    ),
  adminMarkRead: supportAdminProcedure
    .meta({ mcp: false })
    .input(ticketRead)
    .mutation(({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        await lockTicket(tx, ctx, input.ticketId);
        return acknowledge(tx, input, true);
      })
    ),

  /** The customer route also supports appeals. Staff use the separate admin route. */
  get: appealProcedure
    .input(
      ticketPage.extend({
        viewer: ticketViewer.optional(),
        refresh: z.uuidv4().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      if (
        input.viewer &&
        !matchesTicketViewer(
          input.viewer,
          ctx.session.user.id,
          ctx.activeOrganizationId
        )
      )
        throw new TRPCError({ code: 'FORBIDDEN' });
      const org = await resolveOrgId(
        ctx.activeOrganizationId,
        ctx.session.user.id
      );
      return customerOperation(ctx, org, 'read', async (tx, key) => {
        const [ticket] = await tx
          .select()
          .from(saasTickets)
          .where(
            and(
              eq(saasTickets.id, input.id),
              eq(saasTickets.organizationId, org),
              eq(
                saasTickets.organizationId,
                selectedMembership(
                  ctx.session.user.id,
                  ctx.activeOrganizationId
                )
              ),
              eq(saasTickets.userId, ctx.session.user.id)
            )
          )
          .limit(1);
        if (!ticket)
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Ticket not found',
          });
        await lockMembership(
          tx,
          ctx.session.user.id,
          org,
          ctx.activeOrganizationId
        );
        const { messages, nextCursor } = await ticketHistory(
          tx,
          ticket,
          input.cursor
        );
        return {
          ...ticket,
          browserKey: key,
          replyScope: key
            ? createHash('sha256')
                .update(JSON.stringify(['support-reply', key, ticket.id]))
                .digest('hex')
            : null,
          topic: await readTopic(tx, ticket.id),
          unreadMessage: input.cursor
            ? null
            : await pendingRead(tx, ticket.id, false, messages.at(-1)?.id),
          nextCursor,
          messages: messages.map(
            ({ id, userId, isStaff, body, attachments, createdAt }) => ({
              id,
              userId,
              isStaff,
              body,
              attachments,
              createdAt,
            })
          ),
        };
      });
    }),

  replyStatus: appealProcedure
    .meta({ mcp: false })
    .input(
      z.strictObject({
        ticketId: z.uuid(),
        requestId: z.uuidv4(),
        browserKey,
        refresh: z.uuidv4(),
      })
    )
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const org = await resolveOrgId(ctx.activeOrganizationId, userId);
      return customerOperation(
        ctx,
        org,
        'read',
        async (tx) => {
          const ticket = await lockOwnTicket(
            tx,
            userId,
            input.ticketId,
            org,
            ctx.activeOrganizationId
          );
          return {
            delivered: await customerReplyDelivered(
              tx,
              ticket,
              input.requestId,
              input.browserKey
            ),
          };
        },
        input.browserKey
      );
    }),

  formStatus: appealProcedure
    .meta({ mcp: false })
    .input(
      z.strictObject({
        viewer: ticketViewer,
        refresh: z.uuidv4(),
        attempt: z
          .strictObject({
            key: z.string().regex(/^[a-f0-9]{64}$/),
            requestId: z.uuidv4(),
          })
          .optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      if (!matchesTicketViewer(input.viewer, userId, ctx.activeOrganizationId))
        throw new TRPCError({ code: 'FORBIDDEN' });
      const organizationId = await resolveOrgId(
        ctx.activeOrganizationId,
        userId
      );
      return ctx.db.transaction(async (tx) => {
        await lockMembership(
          tx,
          userId,
          organizationId,
          ctx.activeOrganizationId
        );
        const key = await verifyFormBrowser(
          tx,
          ctx,
          organizationId,
          input.attempt?.key
        );
        if (!input.attempt) return { key, id: null };
        const id = await findFormReceipt(tx, {
          userId,
          organizationId,
          siteId: ctx.site?.id ?? null,
          requestId: input.attempt.requestId,
        });
        await verifyFormBrowser(tx, ctx, organizationId, key);
        return { key, id };
      });
    }),

  /** Create a new ticket */
  create: appealProcedure
    .input(
      z.object({
        viewer: ticketViewer.optional(),
        formKey: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        requestId: z.uuidv4().optional(),
        topic: z.enum(ticketTopics).optional(),
        subject: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .refine(
            (v) =>
              !v.includes('\n') &&
              !v.includes('\r') &&
              !v.includes(String.fromCharCode(0))
          ),
        body: z.string().trim().min(1).max(5000),
        fileId: z.string().uuid().optional(),
        priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;

      if (
        input.viewer &&
        !matchesTicketViewer(input.viewer, userId, ctx.activeOrganizationId)
      )
        throw new TRPCError({ code: 'FORBIDDEN' });
      await enforceCreateRateLimit(userId);
      const orgId = await resolveOrgId(ctx.activeOrganizationId, userId);
      const {
        id: ticketId,
        messageId,
        replay,
      } = await customerOperation(
        ctx,
        orgId,
        'create',
        async (tx, _key, banned) => {
          await lockMembership(tx, userId, orgId, ctx.activeOrganizationId);
          const receipt = input.requestId
            ? await lockFormReceipt(tx, {
                ...input,
                requestId: input.requestId,
                userId,
                organizationId: orgId,
                siteId: ctx.site?.id ?? null,
              })
            : {
                id: crypto.randomUUID(),
                messageId: crypto.randomUUID(),
                replay: false,
              };
          if (receipt.replay) {
            return receipt;
          }
          const { id: ticketId, messageId } = receipt;
          if (banned) {
            await tx.execute(
              sql`SELECT pg_advisory_xact_lock(hashtextextended(${'support-appeal:' + userId},0))`
            );
            await enforceBannedSingleTicket(tx, userId);
          }
          await tx.insert(saasTickets).values({
            id: ticketId,
            organizationId: orgId,
            userId,
            subject: input.subject,
            status: 'open',
            priority: input.priority,
          });
          if (input.topic) await insertTopic(tx, ticketId, input.topic);

          await tx.insert(saasTicketMessages).values({
            id: messageId,
            ticketId,
            userId,
            isStaff: false,
            body: input.body,
          });
          await attachSupportFile(
            tx,
            input.fileId,
            userId,
            { staff: false },
            messageId
          );
          await recordUnread(tx, ticketId, messageId);
          await claimStaffEmail(tx, ticketId);
          return receipt;
        },
        input.formKey
      );
      if (replay) return { id: ticketId };

      logAudit({
        db: ctx.db,
        userId,
        action: 'support.create',
        entityType: 'ticket',
        entityId: ticketId,
        metadata: { subject: input.subject, priority: input.priority },
      });

      await notifyStaffInApp(ctx.db, userId, {
        title: 'New support ticket',
        body: 'Open the ticket to review the request.',
        actionUrl: `/dashboard/settings/support/${ticketId}`,
      });

      const customer = await loadCustomer(ctx.db, userId);
      if (customer) {
        void notifyStaffNewTicket({
          ticketId,
          messageId,
          customerId: userId,
          organizationId: orgId,
          subject: input.subject,
          priority: input.priority,
          body: input.body,
          customer,
        });
      }

      return { id: ticketId };
    }),

  /** Reply to a ticket (customer) */
  reply: appealProcedure
    .input(
      z.object({
        requestId: z.uuidv4().optional(),
        browserKey: browserKey.optional(),
        seen: seenTicket.optional(),
        ticketId: z.string().uuid(),
        body: z.string().trim().min(1).max(5000),
        fileId: z.string().uuid().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const org = await resolveOrgId(ctx.activeOrganizationId, userId);
      const { ticket, replay, email, messageId } = await customerOperation(
        ctx,
        org,
        'write',
        async (tx) => {
          const ticket = await lockOwnTicket(
            tx,
            userId,
            input.ticketId,
            org,
            ctx.activeOrganizationId
          );
          const attempt = await replyReceipt(
            tx,
            ticket,
            { actor: userId, staff: false, site: ctx.site?.id ?? null },
            input
          );
          if (attempt.replay)
            return {
              ticket,
              messageId: attempt.id,
              replay: true,
              email: false,
            };
          if (ticket.status === 'closed' || ticket.status === 'resolved') {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Cannot reply to a closed ticket',
            });
          }

          if (input.seen) await assertSeenTicket(tx, ticket, input.seen);
          await enforceUnansweredReplyLimit(tx, input.ticketId);

          const messageId = attempt.id;
          const now = new Date();

          await tx.insert(saasTicketMessages).values({
            id: messageId,
            ticketId: input.ticketId,
            userId: userId,
            createdAt: replyTime(ticket.id),
            isStaff: false,
            body: input.body,
          });

          await attachSupportFile(
            tx,
            input.fileId,
            userId,
            { ticketId: input.ticketId, staff: false },
            messageId
          );
          await sealReply(tx, attempt);
          await recordUnread(tx, ticket.id, messageId);
          // Auto-transition: user reply -> awaiting_admin
          await tx
            .update(saasTickets)
            .set(statusFields('awaiting_admin', now))
            .where(eq(saasTickets.id, input.ticketId));

          return {
            ticket,
            replay: false,
            messageId,
            email: await claimStaffEmail(tx, ticket.id),
          };
        },
        input.browserKey
      );
      if (replay) return { success: true };
      // Broadcast new message via WebSocket
      broadcastTicketEvent(input.ticketId, 'ticket_message', {
        ticketId: input.ticketId,
      });

      // Assigned staff get a targeted ping; an unassigned ticket pings all staff
      // so a reply never lands on nobody.
      const inApp = {
        title: 'Customer reply on ticket',
        body: 'Open the ticket to read the reply.',
        actionUrl: `/dashboard/settings/support/${input.ticketId}`,
      };
      const recipient = await activeAssignee(ctx.db, ticket);
      if (recipient) {
        sendNotification({
          userId: recipient,
          ...inApp,
          type: NotificationType.INFO,
          category: NotificationCategory.SYSTEM,
        });
      } else {
        await notifyStaffInApp(ctx.db, ticket.userId, inApp);
      }

      if (!email) return { success: true };
      const customer = await loadCustomer(ctx.db, ctx.session.user.id);
      if (customer) {
        void notifyStaffCustomerReply({
          ticketId: input.ticketId,
          messageId,
          customerId: ticket.userId,
          organizationId: ticket.organizationId,
          subject: ticket.subject,
          body: input.body,
          customer,
        });
      }

      return { success: true };
    }),

  /** Provide satisfaction feedback on a closed/resolved ticket */
  provideFeedback: protectedProcedure
    .input(
      z.strictObject({
        ticketId: z.string().uuid(),
        seen: seenTicket,
        browserKey: browserKey.optional(),
        satisfaction: z.enum(['negative', 'neutral', 'positive']),
        comment: z.string().trim().max(2000).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const owner = ctx.session.user.id;
      const org = await resolveOrgId(ctx.activeOrganizationId, owner);
      await customerOperation(
        ctx,
        org,
        'feedback',
        async (tx) => {
          const ticket = await lockOwnTicket(
            tx,
            owner,
            input.ticketId,
            org,
            ctx.activeOrganizationId
          );
          await assertSeenTicket(tx, ticket, input.seen);
          if (ticket.status !== 'closed' && ticket.status !== 'resolved') {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Ticket must be closed to provide feedback',
            });
          }
          const comment = input.comment || null;
          if (
            ticket.satisfaction === input.satisfaction &&
            ticket.satisfactionComment === comment
          )
            return;
          if (ticket.satisfaction != null || ticket.satisfactionComment != null)
            throw new TRPCError({ code: 'CONFLICT' });
          await tx
            .update(saasTickets)
            .set({
              satisfaction: input.satisfaction,
              satisfactionComment: comment,
              updatedAt: new Date(),
            })
            .where(
              and(eq(saasTickets.id, ticket.id), eq(saasTickets.userId, owner))
            );
        },
        input.browserKey
      );
      return { success: true };
    }),

  /** Close own ticket */
  close: appealProcedure
    .input(
      z.strictObject({
        ticketId: z.string().uuid(),
        seen: seenTicket,
        browserKey: browserKey.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const owner = ctx.session.user.id;
      const org = await resolveOrgId(ctx.activeOrganizationId, owner);
      const changed = await customerOperation(
        ctx,
        org,
        'write',
        async (tx) => {
          const ticket = await lockOwnTicket(
            tx,
            owner,
            input.ticketId,
            org,
            ctx.activeOrganizationId
          );
          if (ticket.status === 'closed' && input.seen.status !== 'closed') {
            await assertSeenTicket(tx, ticket, {
              ...input.seen,
              status: 'closed',
            });
            return false;
          }
          await assertSeenTicket(tx, ticket, input.seen);
          if (ticket.status === 'closed' || ticket.status === 'resolved')
            return false;
          await tx
            .update(saasTickets)
            .set(statusFields('closed', new Date()))
            .where(
              and(eq(saasTickets.id, ticket.id), eq(saasTickets.userId, owner))
            );
          return true;
        },
        input.browserKey
      );
      if (changed)
        broadcastTicketEvent(input.ticketId, 'ticket_status', {
          ticketId: input.ticketId,
          status: 'closed',
        });
      return { success: true };
    }),

  // ─── Admin (sectionProcedure('support')) ─────────────────────────────────

  /** List all tickets (admin) */
  searchTickets: supportAdminProcedure
    .meta({ mcp: false })
    .input(ticketSearch)
    .mutation(({ ctx, input }) => searchTickets(ctx.db, ctx, input)),

  adminList: supportAdminProcedure
    .input(
      z.object({
        refresh: z.uuidv4().optional(),
        status: z
          .enum([
            'open',
            'awaiting_user',
            'awaiting_admin',
            'resolved',
            'closed',
          ])
          .optional(),
        priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
        topic: z.enum(ticketTopics).optional(),
        starred: z.boolean().optional(),
        unread: z.boolean().optional(),
        assignedTo: z.string().max(200).optional(),
        userId: z.string().uuid().optional(),
        page: z.number().int().min(1).max(MAX_PAGE).default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
      })
    )
    .query(async ({ ctx, input }) => {
      const { page, pageSize, offset } = parsePagination(input);

      // Only the existing server-authenticated MCP path may list without a browser.
      const identity = ctx.session;
      const mcp =
        !input.refresh &&
        '__mcp' in identity &&
        identity.__mcp === true &&
        !identity.session?.id &&
        ctx.headers.has('authorization');
      if (!mcp && !(await activeSupportBrowser(ctx.db, ctx)))
        throw new TRPCError({ code: 'FORBIDDEN' });
      const enabled = await canReadFollowUps(ctx.db, ctx);
      const reads = enabled && (await readsInstalled(ctx.db));
      const topics = enabled && (await topicsInstalled(ctx.db));
      if (input.topic && !topics) throw new TRPCError({ code: 'FORBIDDEN' });
      if (input.unread && !reads) throw new TRPCError({ code: 'FORBIDDEN' });
      if (input.starred && !enabled) throw new TRPCError({ code: 'FORBIDDEN' });
      const conditions = [];
      if (input.topic)
        conditions.push(
          sql`EXISTS(SELECT 1 FROM public.saas_support_topics p WHERE p.ticket_id=${saasTickets.id} AND p.topic=${input.topic})`
        );
      if (input.unread) conditions.push(teamUnread(ctx.session.user.id));
      if (input.starred)
        conditions.push(sql`${followUpRevision()} IS NOT NULL`);
      if (input.userId) conditions.push(eq(saasTickets.userId, input.userId));
      if (input.status) conditions.push(eq(saasTickets.status, input.status));
      if (input.priority)
        conditions.push(eq(saasTickets.priority, input.priority));
      if (input.assignedTo)
        conditions.push(eq(saasTickets.assignedTo, input.assignedTo));

      const where = conditions.length > 0 ? and(...conditions) : undefined;

      const [items, [countRow]] = await Promise.all([
        ctx.db
          .select({
            id: saasTickets.id,
            organizationId: saasTickets.organizationId,
            userId: saasTickets.userId,
            subject: saasTickets.subject,
            topic: ticketTopic(topics),
            status: saasTickets.status,
            priority: saasTickets.priority,
            assignedTo: saasTickets.assignedTo,
            hasUnread: reads
              ? teamUnread(ctx.session.user.id)
              : sql<boolean>`false`,
            followUp: enabled ? followUpRevision() : sql<string | null>`NULL`,
            source: saasTickets.source,
            createdAt: saasTickets.createdAt,
            updatedAt: saasTickets.updatedAt,
          })
          .from(saasTickets)
          .where(where)
          .orderBy(desc(saasTickets.updatedAt), desc(saasTickets.id))
          .offset(offset)
          .limit(pageSize),
        ctx.db.select({ count: count() }).from(saasTickets).where(where),
      ]);

      const results = {
        ...paginatedResult(items, countRow?.count ?? 0, page, pageSize),
        followUps: enabled,
        topics,
        reads,
        teamInbox: reads ? await teamInbox(ctx.db, ctx.session.user.id) : null,
        outboundDrafts: enabled && (await outboundAvailable(ctx.db)),
      };
      if (!mcp && !(await activeSupportBrowser(ctx.db, ctx)))
        throw new TRPCError({ code: 'FORBIDDEN' });
      return results;
    }),

  /** How many tickets a sweep would close. */
  waitingTickets: supportAdminProcedure
    .meta({ mcp: false })
    .input(waitingTickets)
    .query(async ({ ctx, input }) => ({
      total: await countWaiting(ctx.db, ctx, input.olderThanDays),
    })),
  /** Close tickets whose member never answered. */
  closeWaiting: supportAdminProcedure
    .meta({ mcp: false })
    .input(closeWaiting)
    .mutation(async ({ ctx, input }) => ({
      closed: await closeWaitingTickets(ctx.db, ctx, input),
    })),

  // Never expose draft bodies in URLs.
  outboundQueue: supportAdminProcedure
    .meta({ mcp: false })
    .input(outboundPage)
    .query(({ ctx, input }) => listOutbound(ctx.db, ctx, input)),
  inspectOutbound: supportAdminProcedure
    .meta({ mcp: false })
    .input(outboundRecipient)
    .mutation(({ ctx, input }) => readOutbound(ctx.db, ctx, input)),
  changeOutbound: supportAdminProcedure
    .meta({ mcp: false })
    .input(outboundChange)
    .mutation(async ({ ctx, input }) => {
      const result = await changeOutbound(ctx.db, ctx, input);
      if (result.action !== 'send') return result;
      const { ticketId, messageId, organizationId, subject, body } = result;
      sendNotification({
        userId: input.userId,
        title: 'Message from support',
        body: 'Open the ticket to read the message.',
        type: NotificationType.INFO,
        category: NotificationCategory.SYSTEM,
        actionUrl: `/account/support/${ticketId}`,
      });
      const customer = await loadCustomer(ctx.db, input.userId);
      if (customer)
        void notifyCustomerStaffReply({
          ticketId,
          messageId,
          customerId: input.userId,
          organizationId,
          subject,
          body,
          customer,
        });
      return { action: result.action, ticketId, emailed: Boolean(customer) };
    }),
  setFollowUp: supportAdminProcedure
    .meta({ mcp: false })
    .input(followUpChange)
    .mutation(({ ctx, input }) => setFollowUp(ctx.db, ctx, input)),

  /** Get any ticket + messages (admin) */
  adminGet: supportAdminProcedure
    .meta({ mcp: false })
    .input(ticketPage.extend({ refresh: z.uuidv4().optional() }))
    .query(async ({ ctx, input }) => {
      if (!(await activeSupportBrowser(ctx.db, ctx)))
        throw new TRPCError({ code: 'FORBIDDEN' });
      const [ticket] = await ctx.db
        .select()
        .from(saasTickets)
        .where(eq(saasTickets.id, input.id))
        .limit(1);

      if (!ticket) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Ticket not found' });
      }

      // Get creator info
      const [creator] = await ctx.db
        .select({ id: user.id, name: user.name, email: user.email })
        .from(user)
        .where(eq(user.id, ticket.userId))
        .limit(1);

      const history = await ticketHistory(ctx.db, ticket, input.cursor);
      const result = {
        ...ticket,
        topic: await readTopic(ctx.db, ticket.id),
        ...history,
        unreadMessage:
          input.cursor || ticket.userId === ctx.session.user.id
            ? null
            : await pendingRead(
                ctx.db,
                ticket.id,
                true,
                history.messages.at(-1)?.id
              ),
        staffDraft: await readStaffDraft(ctx.db, ctx, ticket),
        creator: creator ?? null,
        assignees: await supportStaff(ctx.db, ticket.userId),
      };
      if (!(await activeSupportBrowser(ctx.db, ctx)))
        throw new TRPCError({ code: 'FORBIDDEN' });
      return result;
    }),

  adminDraft: supportAdminProcedure
    .meta({ mcp: false })
    .input(draftChange)
    .mutation(({ ctx, input }) => changeStaffDraft(ctx.db, ctx, input)),

  /** Staff reply (isStaff=true) */
  adminReply: supportAdminProcedure
    .meta({ mcp: false })
    .input(staffReply)
    .mutation(async ({ ctx, input }) => {
      const { ticket, replay, messageId } = await commitStaffReply(
        ctx.db,
        ctx,
        input,
        ctx.site?.id ?? null
      );
      if (replay) return { success: true };

      // Broadcast new message via WebSocket
      broadcastTicketEvent(input.ticketId, 'ticket_message', {
        ticketId: input.ticketId,
      });

      // Notify ticket creator
      sendNotification({
        userId: ticket.userId,
        title: 'Staff reply on your ticket',
        body: 'Open the ticket to read the reply.',
        type: NotificationType.INFO,
        category: NotificationCategory.SYSTEM,
        actionUrl: `/account/support/${input.ticketId}`,
      });

      // Email too: the in-app notification only reaches a customer who is signed in.
      const customer = await loadCustomer(ctx.db, ticket.userId);
      if (customer) {
        void notifyCustomerStaffReply({
          ticketId: input.ticketId,
          messageId,
          customerId: ticket.userId,
          organizationId: ticket.organizationId,
          subject: ticket.subject,
          body: input.body,
          customer,
        });
      }

      return { success: true };
    }),

  /** Assign ticket to admin user */
  assign: supportAdminProcedure
    .input(
      z
        .object({
          ticketId: z.string().uuid(),
          assignedTo: z.string().uuid().nullable(),
          expectedAssignedTo: z.string().min(1).max(200).nullable(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      await changeAssignee(ctx.db, ctx.session.user.id, input);

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'support.assign',
        entityType: 'ticket',
        entityId: input.ticketId,
        metadata: { assignedTo: input.assignedTo },
      });

      return { success: true };
    }),

  /** Manual status transition */
  changeStatus: supportAdminProcedure
    .meta({ mcp: false })
    .input(
      z.strictObject({
        ticketId: z.string().uuid(),
        status: supportStatus,
        seen: seenTicket,
      })
    )
    .mutation(async ({ ctx, input }) => {
      const ticket = await ctx.db.transaction(async (tx) => {
        const current = await lockTicket(tx, ctx, input.ticketId);
        await assertSeenTicket(tx, current, input.seen);
        if (current.status === input.status) return null;
        await tx
          .update(saasTickets)
          .set(statusFields(input.status, new Date()))
          .where(eq(saasTickets.id, current.id));
        return current;
      });
      if (!ticket) return { success: true };

      // Broadcast status change via WebSocket
      broadcastTicketEvent(input.ticketId, 'ticket_status', {
        ticketId: input.ticketId,
        status: input.status,
      });

      if (ticket) {
        sendNotification({
          userId: ticket.userId,
          title: `Ticket ${input.status}`,
          body: 'Open the ticket to review the status change.',
          type:
            input.status === 'resolved'
              ? NotificationType.SUCCESS
              : NotificationType.INFO,
          category: NotificationCategory.SYSTEM,
          actionUrl: `/account/support/${input.ticketId}`,
        });
      }

      return { success: true };
    }),

  /** Get ticket stats (admin) */
  getStats: supportAdminProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db
      .select({
        status: saasTickets.status,
        count: count(),
      })
      .from(saasTickets)
      .groupBy(saasTickets.status);

    const stats: Record<string, number> = { total: 0 };
    for (const row of rows) {
      stats[row.status] = row.count;
      stats.total += row.count;
    }
    return stats;
  }),
});
