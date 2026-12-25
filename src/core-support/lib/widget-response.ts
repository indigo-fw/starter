import { supportChatConfig } from '../config';
import {
  saasSupportChatSessions as sessions,
  saasSupportChatMessages as turns,
} from '../schema/support-chat';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';

import {
  lockUserWriteFence,
  userWritableCondition,
} from '@/core/lib/analytics/user-write-fence';
import type { DrizzleDB } from '@/server/db';

const active = (sessionId: string) =>
  and(
    eq(sessions.id, sessionId),
    eq(sessions.status, 'ai_active'),
    isNull(sessions.ticketId),
    userWritableCondition(sql`${sessions.userId}`)
  );

/** Providers run outside the transaction. Only the newest user turn can publish. */
export async function resolveWidgetReply(
  db: DrizzleDB,
  sessionId: string,
  turnId: string,
  callAI: (messages: { role: string; body: string }[]) => Promise<string | null>
) {
  const latest = await db
    .select({
      id: turns.id,
      role: turns.role,
      body: turns.body,
      owner: sessions.userId,
    })
    .from(turns)
    .innerJoin(sessions, eq(sessions.id, turns.sessionId))
    .where(active(sessionId))
    .orderBy(desc(turns.createdAt), desc(turns.id))
    .limit(50);
  if (latest[0]?.id !== turnId || latest[0].role !== 'user') return null;
  const owner = latest[0].owner;
  let reply: string | null = null;
  if (
    latest.length < Math.min(50, supportChatConfig.maxMessagesBeforeEscalation)
  ) {
    try {
      reply =
        (
          await callAI(
            latest.reverse().map(({ role, body }) => ({ role, body }))
          )
        )?.trim() || null;
    } catch {
      reply = null;
    }
  }
  const prefix = '[ESCALATE]';
  const escalated = !reply || reply.startsWith(prefix);
  const body =
    (reply?.startsWith(prefix) ? reply.slice(prefix.length).trim() : reply) ||
    supportChatConfig.escalationMessage;
  return db.transaction(async (tx) => {
    if (owner) await lockUserWriteFence(tx, owner);
    const [activeSession] = await tx
      .select({ id: sessions.id, owner: sessions.userId })
      .from(sessions)
      .where(active(sessionId))
      .limit(1)
      .for('update');
    if (!activeSession || activeSession.owner !== owner) return null;
    const [current] = await tx
      .select({ id: turns.id })
      .from(turns)
      .where(eq(turns.sessionId, sessionId))
      .orderBy(desc(turns.createdAt), desc(turns.id))
      .limit(1);
    if (current?.id !== turnId) return null;
    const message = {
      id: crypto.randomUUID(),
      sessionId,
      role: 'ai',
      body: body.slice(0, 5000),
    };
    const [saved] = await tx
      .insert(turns)
      .values({
        ...message,
        createdAt: sql`clock_timestamp()`,
        metadata: escalated ? { escalated: true } : undefined,
      })
      .returning({ createdAt: turns.createdAt });
    if (!saved) throw new Error('Support response did not persist');
    if (escalated)
      await tx
        .update(sessions)
        .set({ status: 'escalated' })
        .where(eq(sessions.id, sessionId));
    return {
      message: { ...message, createdAt: saved.createdAt.toISOString() },
      escalated,
    };
  });
}
