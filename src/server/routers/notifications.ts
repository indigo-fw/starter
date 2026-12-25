import {
  browserDevice,
  deviceConfig,
  deviceRemoval,
  inspectDevice,
  removeDevice,
  saveDevice,
} from '../lib/push-devices';
import { createTRPCRouter, protectedProcedure } from '../trpc';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, getTableColumns, sql } from 'drizzle-orm';
import { z } from 'zod';

import { verifyCurrentBrowser } from '@/core/lib/auth/current-browser';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { saasNotifications, saasPushSubscriptions } from '@/server/db/schema';

// Accept existing millisecond cursors and preserve all six fractional digits on new pages.
const notificationCursor = z
  .string()
  .max(228)
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:\d{3})?Z\|[a-zA-Z0-9._:-]{1,200}$/
  )
  .refine(
    (value) =>
      !value.startsWith('0000-') &&
      z.iso.datetime().safeParse(value.split('|')[0]).success
  );

const inbox = z
  .object({
    owner: z.string().min(1).max(200),
    browserId: z.string().min(1).max(200),
  })
  .strict()
  .optional();
const inboxItem = z.object({ id: z.string().min(1).max(200), inbox }).strict();

async function withInbox<T>(
  ctx: {
    db: DrizzleDB;
    session: { user: { id: string }; session: { id?: string } };
    activeOrganizationId: string | null;
  },
  expected: z.infer<typeof inbox>,
  run: (tx: DrizzleDBOrTx) => Promise<T>
) {
  const deny = (): never => {
    throw new TRPCError({ code: 'UNAUTHORIZED' });
  };
  // Only the authenticated MCP adapter constructs this server-side marker.
  if (
    '__mcp' in ctx.session &&
    ctx.session.__mcp === true &&
    !ctx.session.session?.id &&
    !expected
  )
    return ctx.db.transaction(run);
  const userId = ctx.session.user.id;
  const sessionId = ctx.session.session?.id;
  if (
    !expected ||
    !sessionId ||
    isImpersonation(ctx.session.session) ||
    expected.owner !== userId ||
    expected.browserId !== sessionId
  )
    return deny();
  const identity = {
    userId,
    sessionId,
    activeOrganizationId: ctx.activeOrganizationId,
  };
  return ctx.db.transaction(async (tx) => {
    await verifyCurrentBrowser(tx, identity, deny);
    const result = await run(tx);
    await verifyCurrentBrowser(tx, identity, deny);
    return result;
  });
}

const unexpired = sql`(${saasNotifications.expiresAt} IS NULL OR ${saasNotifications.expiresAt} > clock_timestamp())`;

export const notificationsRouter = createTRPCRouter({
  /** List notifications for the current user (cursor-paginated) */
  list: protectedProcedure
    .input(
      z.object({
        inbox,
        unreadOnly: z.boolean().default(false),
        limit: z.number().int().min(1).max(100).default(20),
        cursor: notificationCursor.optional(),
      })
    )
    .query(({ ctx, input }) =>
      withInbox(ctx, input.inbox, async (db) => {
        const conditions = [eq(saasNotifications.userId, ctx.session.user.id)];

        if (input.unreadOnly) {
          conditions.push(eq(saasNotifications.read, false));
        }

        // Filter out expired notifications
        conditions.push(unexpired);

        if (input.cursor) {
          const sep = input.cursor.indexOf('|');
          const instant = input.cursor.slice(0, sep);
          const id = input.cursor.slice(sep + 1);
          conditions.push(
            sql`(${saasNotifications.createdAt},${saasNotifications.id}) < (${instant}::timestamptz AT TIME ZONE 'UTC',${id}::text)`
          );
        }
        const results = await db
          .select({
            ...getTableColumns(saasNotifications),
            cursorTime: sql<string>`to_char(${saasNotifications.createdAt},'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
          })
          .from(saasNotifications)
          .where(and(...conditions))
          .orderBy(
            desc(saasNotifications.createdAt),
            desc(saasNotifications.id)
          )
          .limit(input.limit + 1);

        const hasMore = results.length > input.limit;
        const page = hasMore ? results.slice(0, -1) : results;
        const last = page.at(-1);
        const items = page.map(({ cursorTime: _cursorTime, ...item }) => item);
        const nextCursor =
          hasMore && last ? `${last.cursorTime}|${last.id}` : undefined;

        return {
          items,
          hasMore,
          nextCursor,
        };
      })
    ),

  /** Get unread notification count for the current user */
  unreadCount: protectedProcedure
    .input(z.object({ inbox }).strict().optional())
    .query(({ ctx, input }) =>
      withInbox(ctx, input?.inbox, async (db) => {
        const [result] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(saasNotifications)
          .where(
            and(
              eq(saasNotifications.userId, ctx.session.user.id),
              eq(saasNotifications.read, false),
              unexpired
            )
          );

        return result?.count ?? 0;
      })
    ),

  /** Mark a single notification as read */
  markRead: protectedProcedure.input(inboxItem).mutation(({ ctx, input }) =>
    withInbox(ctx, input.inbox, async (db) => {
      await db
        .update(saasNotifications)
        .set({ read: true, readAt: new Date() })
        .where(
          and(
            eq(saasNotifications.read, false),
            eq(saasNotifications.id, input.id),
            unexpired,
            eq(saasNotifications.userId, ctx.session.user.id)
          )
        );
      return { success: true };
    })
  ),

  /** Mark all unread notifications as read */
  markAllRead: protectedProcedure
    .input(z.object({ inbox }).strict().optional())
    .mutation(({ ctx, input }) =>
      withInbox(ctx, input?.inbox, async (db) => {
        await db
          .update(saasNotifications)
          .set({ read: true, readAt: new Date() })
          .where(
            and(
              eq(saasNotifications.userId, ctx.session.user.id),
              eq(saasNotifications.read, false),
              unexpired
            )
          );
        return { success: true };
      })
    ),

  /** Delete a single notification */
  delete: protectedProcedure.input(inboxItem).mutation(({ ctx, input }) =>
    withInbox(ctx, input.inbox, async (db) => {
      await db
        .delete(saasNotifications)
        .where(
          and(
            eq(saasNotifications.id, input.id),
            unexpired,
            eq(saasNotifications.userId, ctx.session.user.id)
          )
        );
      return { success: true };
    })
  ),

  // ─── Push notifications ─────────────────────────────────────────────────

  // Legacy dashboard toggles only know the account-wide count.
  pushEnabled: protectedProcedure.meta({ mcp: false }).query(() => false),
  pushStatus: protectedProcedure.meta({ mcp: false }).query(async ({ ctx }) => {
    const [row] = await ctx.db
      .select({ count: sql<number>`count(*)::int` })
      .from(saasPushSubscriptions)
      .where(eq(saasPushSubscriptions.userId, ctx.session.user.id));
    return { subscriptionCount: row?.count ?? 0 };
  }),
  deviceConfig: protectedProcedure
    .meta({ mcp: false })
    .query(({ ctx }) => deviceConfig(ctx)),
  pushDeviceStatus: protectedProcedure
    .meta({ mcp: false })
    .input(browserDevice)
    .mutation(({ ctx, input }) => inspectDevice(ctx, input)),
  pushSubscribe: protectedProcedure
    .meta({ mcp: false })
    .input(browserDevice)
    .mutation(({ ctx, input }) => saveDevice(ctx, input)),
  pushUnsubscribe: protectedProcedure
    .meta({ mcp: false })
    .input(
      deviceRemoval
        .partial({ p256dh: true, auth: true, registrationId: true })
        .refine(
          (d) => !!d.auth && !!d.p256dh && !!d.binding && !!d.registrationId
        )
    )
    .mutation(({ ctx, input }) =>
      removeDevice(ctx, deviceRemoval.parse(input))
    ),
});
