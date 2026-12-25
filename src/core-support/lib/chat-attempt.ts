import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';

import { uuidV5 } from '@/core/lib/identity/legacy-uuid';
import type { DbClient } from '@/server/db';

// Only after locking the chat and checking the visitor or current staff session.
// A request UUID identifies one attempt across chats. It grants no access.
export async function chatAttempt(
  tx: DbClient,
  session: { id: string; userId: string | null },
  actor: { role: 'user' | 'agent'; id: string | null; site: string | null },
  input: { requestId?: string; body: string }
) {
  if (!input.requestId)
    return { id: crypto.randomUUID(), replay: false, metadata: undefined };
  const id = uuidV5(
    'f6e34396-52fa-4a56-85c0-e3b69ca3560e',
    input.requestId.toLowerCase()
  );
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'support-chat-v1',
        id,
        session.id,
        session.userId,
        actor.role,
        actor.id,
        actor.site,
        input.body,
      ])
    )
    .digest('hex');
  const metadata = { chatAttempt: digest };
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${'support-chat:' + id},0))`
  );
  const [existing] = await tx.execute<{ matches: boolean }>(sql`
    SELECT session_id=${session.id} AND role=${actor.role} AND body=${input.body}
      AND metadata=${JSON.stringify(metadata)}::text::jsonb AS matches
    FROM public.saas_support_chat_messages WHERE id=${id} LIMIT 1 FOR SHARE`);
  if (existing && existing.matches !== true)
    throw new TRPCError({ code: 'CONFLICT' });
  return { id, replay: !!existing, metadata };
}

/** Check only after locking the parent chat. Writers take the same lock. */
export async function assertChatCurrent(
  tx: DbClient,
  sessionId: string,
  seen: {
    status: string;
    latest: string | null;
    ticketId: string | null;
    emailRequested: boolean;
  }
) {
  const [current] = await tx.execute<{ matches: boolean }>(sql`
    SELECT c.status=${seen.status}
      AND c.ticket_id IS NOT DISTINCT FROM ${seen.ticketId}::text
      AND coalesce(c.user_id IS NULL AND c.ticket_id IS NULL AND c.email IS NOT NULL AND c.metadata->'followUpConfirmed'='true'::jsonb,false)=${seen.emailRequested}
      AND (SELECT m.id FROM public.saas_support_chat_messages m
           WHERE m.session_id=c.id ORDER BY m.created_at DESC,m.id DESC LIMIT 1)
          IS NOT DISTINCT FROM ${seen.latest}::text AS matches
    FROM public.saas_support_chat_sessions c WHERE c.id=${sessionId} LIMIT 1`);
  if (current?.matches !== true)
    throw new TRPCError({
      code: 'CONFLICT',
      message:
        'The chat changed. Review the latest messages before continuing.',
    });
}
