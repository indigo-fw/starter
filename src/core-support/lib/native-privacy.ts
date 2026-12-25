import {
  saasSupportChatSessions as sessions,
  saasSupportChatMessages as turns,
} from '../schema/support-chat';
import {
  saasTicketMessages as replies,
  saasTickets as tickets,
} from '../schema/support-tickets';
import { exportSupportFiles, filesInstalled } from './private-files';
import { ticketTopic, topicsInstalled } from './ticket-topics';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';

import { withUserErasureWrite } from '@/core/lib/analytics/user-write-fence';
import { registerHook } from '@/core/lib/module/module-hooks';
import type { DrizzleDB } from '@/server/db';

const nativeSources = ['form', 'chat', 'staff_outbound'];
async function collect<T extends { id: string }>(
  page: (after: string | undefined) => Promise<T[]>
) {
  const rows: T[] = [];
  let after: string | undefined;
  for (;;) {
    const next = await page(after);
    rows.push(...next);
    if (next.length < 100) return rows;
    after = next.at(-1)?.id;
  }
}

/** Only delivered messages. Exclude staff notes, device IDs, metadata and delivery addresses. */
export function registerNativeSupportPrivacy(db: DrizzleDB) {
  const removeExport = registerHook(
    'user.export',
    async (value, bundle) => {
      const userId = z.string().uuid().parse(value);
      bundle.support = await db.transaction(
        async (tx) => {
          const threads = [];
          const topics = await topicsInstalled(tx);
          for (const ticket of await collect((after) =>
            tx
              .select({
                id: tickets.id,
                subject: tickets.subject,
                topic: ticketTopic(topics),
                source: tickets.source,
                priority: tickets.priority,
                status: tickets.status,
                createdAt: tickets.createdAt,
                updatedAt: tickets.updatedAt,
                satisfaction: tickets.satisfaction,
                satisfactionComment: tickets.satisfactionComment,
              })
              .from(tickets)
              .where(
                and(
                  eq(tickets.userId, userId),
                  inArray(tickets.source, nativeSources),
                  after ? gt(tickets.id, after) : undefined
                )
              )
              .orderBy(asc(tickets.id))
              .limit(100)
          )) {
            const messages = await collect((after) =>
              tx
                .select({
                  id: replies.id,
                  isStaff: replies.isStaff,
                  body: replies.body,
                  createdAt: replies.createdAt,
                })
                .from(replies)
                .where(
                  and(
                    eq(replies.ticketId, ticket.id),
                    after ? gt(replies.id, after) : undefined
                  )
                )
                .orderBy(asc(replies.id))
                .limit(100)
            );
            threads.push({ ...ticket, messages });
          }
          const chats = [];
          for (const session of await collect((after) =>
            tx
              .select({
                id: sessions.id,
                subject: sessions.subject,
                status: sessions.status,
                createdAt: sessions.createdAt,
              })
              .from(sessions)
              .where(
                and(
                  eq(sessions.userId, userId),
                  after ? gt(sessions.id, after) : undefined
                )
              )
              .orderBy(asc(sessions.id))
              .limit(100)
          )) {
            const messages = await collect((after) =>
              tx
                .select({
                  id: turns.id,
                  role: turns.role,
                  body: turns.body,
                  createdAt: turns.createdAt,
                })
                .from(turns)
                .where(
                  and(
                    eq(turns.sessionId, session.id),
                    after ? gt(turns.id, after) : undefined
                  )
                )
                .orderBy(asc(turns.id))
                .limit(100)
            );
            chats.push({ ...session, messages });
          }
          return { threads, chats };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' }
      );
    },
    { id: 'core-support.native.export' }
  );
  const removeAssets = registerHook(
    'user.export.assets',
    async (value, assets) =>
      exportSupportFiles(db, z.string().uuid().parse(value), assets),
    { id: 'core-support.native.files' }
  );
  const removeErase = registerHook(
    'user.anonymize.prepare',
    async (value) => {
      const userId = z.string().uuid().parse(value);
      await withUserErasureWrite(db, userId, async (tx) => {
        await tx
          .delete(tickets)
          .where(
            and(
              eq(tickets.userId, userId),
              inArray(tickets.source, nativeSources)
            )
          );
        await tx.delete(sessions).where(eq(sessions.userId, userId));
        await tx
          .update(tickets)
          .set({ assignedTo: null })
          .where(eq(tickets.assignedTo, userId));
        if (await filesInstalled(tx)) {
          await tx.execute(
            sql`DELETE FROM public.saas_support_files WHERE uploader_id=${userId} AND message_id IS NULL`
          );
          await tx.execute(
            sql`UPDATE public.saas_support_files SET uploader_id=NULL WHERE uploader_id=${userId} AND staff`
          );
        }
        const [outbound] = await tx.execute<{ ready: boolean }>(
          sql`SELECT to_regclass('public.saas_support_outbound_drafts') IS NOT NULL AS ready`
        );
        if (outbound?.ready)
          await tx.execute(
            sql`DELETE FROM public.saas_support_outbound_drafts WHERE user_id=${userId} OR drafted_by_id=${userId} OR edited_by_id=${userId}`
          );
        const [hasDrafts] = await tx.execute<{ ready: boolean }>(
          sql`SELECT to_regclass('public.saas_support_staff_drafts') IS NOT NULL AS ready`
        );
        if (hasDrafts?.ready) {
          await tx.execute(
            sql`DELETE FROM public.saas_support_staff_drafts WHERE drafted_by_id=${userId} OR edited_by_id=${userId}`
          );
          await tx.execute(
            sql`UPDATE public.saas_support_reply_authorship SET drafted_by_id=NULL WHERE drafted_by_id=${userId}`
          );
          await tx.execute(
            sql`UPDATE public.saas_support_reply_authorship SET edited_by_id=NULL WHERE edited_by_id=${userId}`
          );
        }
      });
    },
    { id: 'core-support.native.erase' }
  );
  return () => {
    removeAssets();
    removeExport();
    removeErase();
  };
}
