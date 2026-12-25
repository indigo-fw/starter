import { saasSupportChatMessages as turns } from '../schema/support-chat';
import { TRPCError } from '@trpc/server';
import { asc, eq } from 'drizzle-orm';

import type { DbClient } from '@/server/db';

export async function chatTranscript(db: DbClient, id: string) {
  const rows = await db
    .select({ role: turns.role, body: turns.body, createdAt: turns.createdAt })
    .from(turns)
    .where(eq(turns.sessionId, id))
    .orderBy(asc(turns.createdAt), asc(turns.id))
    .limit(201);
  if (rows.length > 200)
    throw new TRPCError({
      code: 'PAYLOAD_TOO_LARGE',
      message:
        'Chat is too long to attach. Please open a separate support ticket.',
    });
  return rows
    .map(
      (m) =>
        `**${m.role === 'user' ? 'You' : m.role === 'ai' ? 'AI' : 'Agent'}** (${new Date(m.createdAt).toISOString()}):\n${m.body}`
    )
    .join('\n\n---\n\n');
}
