import {
  saasSupportChatSessions as chats,
  saasSupportChatMessages as messages,
} from '../schema/support-chat';
import { and, asc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import type { DrizzleDB } from '@/server/db';

export async function closeIdleChats(db: DrizzleDB, cutoff: Date) {
  const idle = and(
    eq(chats.status, 'ai_active'),
    lt(chats.createdAt, cutoff),
    isNull(chats.ticketId),
    sql`coalesce(${chats.metadata}->'followUpConfirmed','false'::jsonb)='false'::jsonb`,
    userWritableCondition(sql`${chats.userId}`),
    sql`NOT EXISTS (SELECT 1 FROM ${messages} m WHERE m.session_id=${chats.id}
      AND m.created_at>=${cutoff.toISOString()}::timestamptz AT TIME ZONE 'UTC')`
  );
  return db.transaction(async (tx) => {
    const candidates = await tx
      .select({ id: chats.id })
      .from(chats)
      .where(idle)
      .orderBy(asc(chats.createdAt), asc(chats.id))
      .limit(100)
      .for('update', { skipLocked: true });
    if (!candidates.length) return 0;
    // A sender may have committed between the first snapshot and our parent lock.
    // Use a fresh statement snapshot while all selected chat rows remain locked.
    const closed = await tx
      .update(chats)
      .set({ status: 'closed', closedAt: new Date() })
      .where(
        and(
          inArray(
            chats.id,
            candidates.map((c) => c.id)
          ),
          idle
        )
      )
      .returning({ id: chats.id });
    return closed.length;
  });
}
