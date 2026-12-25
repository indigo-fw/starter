import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import { uuidV5 } from '@/core/lib/identity/legacy-uuid';
import type { DbClient } from '@/server/db';

export const supportStatus = z.enum([
  'open',
  'awaiting_user',
  'awaiting_admin',
  'resolved',
  'closed',
]);
export const seenTicket = z.strictObject({
  status: supportStatus,
  latest: z.string().min(1).max(200).nullable(),
});
type Seen = z.infer<typeof seenTicket>;
export function statusFields(status: z.infer<typeof supportStatus>, now: Date) {
  return {
    status,
    updatedAt: now,
    closedAt: status === 'closed' ? now : null,
    resolvedAt: status === 'resolved' ? now : null,
  };
}
// Lock the ticket before comparing its current timeline.
export async function assertSeenTicket(
  tx: DbClient,
  ticket: { id: string; status: string },
  seen: Seen
) {
  const [row] = await tx.execute<{ id: string }>(
    sql`SELECT id FROM public.saas_ticket_messages WHERE ticket_id=${ticket.id} ORDER BY created_at DESC,id DESC LIMIT 1`
  );
  if (ticket.status !== seen.status || (row?.id ?? null) !== seen.latest)
    throw new TRPCError({
      code: 'CONFLICT',
      message:
        'The ticket changed. Review the latest replies before continuing.',
    });
}

type Input = {
  browserKey?: string;
  requestId?: string;
  body: string;
  fileId?: string;
  draftRevision?: string;
  statusAfter?: string;
  seen?: Seen;
};
type Scope = { actor: string; staff: boolean; site: string | null };
type Thread = {
  id: string;
  userId: string;
  organizationId: string;
  status: string;
};
async function lockReply(tx: DbClient, requestId: string) {
  const id = uuidV5(
    'f0522246-f263-4cd7-97f4-0327d928e3ce',
    requestId.toLowerCase()
  );
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${'support-reply:' + id},0))`
  );
  return id;
}
function browserStamp(id: string, key: string) {
  return createHash('sha256')
    .update(JSON.stringify(['support-recovery', id, key]))
    .digest('hex');
}

// The caller has locked the current member's ticket and checked the browser.
export async function customerReplyDelivered(
  tx: DbClient,
  ticket: Thread,
  requestId: string,
  key: string
) {
  const id = await lockReply(tx, requestId);
  const [row] = await tx.execute<{ id: string }>(sql`
    SELECT id FROM public.saas_ticket_messages
    WHERE id=${id} AND ticket_id=${ticket.id} AND user_id=${ticket.userId} AND is_staff=false
    AND attachments->>'supportBrowser'=${browserStamp(id, key)} AND attachments ? 'supportReply'
    LIMIT 1 FOR SHARE`);
  return !!row;
}

// An attempt is global. A retry in another scope must fail instead of posting a second message.
export async function replyReceipt(
  tx: DbClient,
  ticket: Thread,
  scope: Scope,
  input: Input
) {
  if (!input.requestId)
    return { id: crypto.randomUUID(), replay: false } as const;
  const id = await lockReply(tx, input.requestId);
  const stamp = input.browserKey
    ? browserStamp(id, input.browserKey)
    : undefined;
  const receipt = createHash('sha256')
    .update(
      JSON.stringify([
        'reply-v1',
        id,
        ticket.id,
        ticket.organizationId,
        ticket.userId,
        scope.site,
        scope.actor,
        scope.staff,
        input.body,
        input.fileId ?? null,
        input.draftRevision ?? null,
        input.statusAfter ?? null,
        input.seen?.status ?? null,
        input.seen?.latest ?? null,
      ])
    )
    .digest('hex');
  const [row] = await tx.execute<{ matches: boolean; created: Date }>(sql`
 SELECT m.ticket_id=${ticket.id} AND m.user_id=${scope.actor} AND m.is_staff=${scope.staff}
 AND m.body=${input.body} AND m.attachments=${JSON.stringify({ supportReply: receipt, supportFile: input.fileId, supportBrowser: stamp })}::text::jsonb AS matches,
 m.created_at AS created FROM public.saas_ticket_messages m WHERE m.id=${id} LIMIT 1 FOR SHARE`);
  if (row && row.matches !== true) throw new TRPCError({ code: 'CONFLICT' });
  return { id, receipt, stamp, replay: !!row, created: row?.created };
}

export async function sealReply(
  tx: DbClient,
  attempt: { id: string; receipt?: string; stamp?: string }
) {
  if (!attempt.receipt) return;
  const [row] = await tx.execute(
    sql`UPDATE public.saas_ticket_messages SET attachments=COALESCE(attachments,'{}'::jsonb)||${JSON.stringify({ supportReply: attempt.receipt, supportBrowser: attempt.stamp })}::text::jsonb WHERE id=${attempt.id} RETURNING id`
  );
  if (!row) throw new TRPCError({ code: 'CONFLICT' });
}

// A waiting transaction may have started before the message it follows.
export function replyTime(id: string) {
  return sql`GREATEST(clock_timestamp() AT TIME ZONE 'UTC',(SELECT max(created_at)+interval '1 millisecond' FROM public.saas_ticket_messages WHERE ticket_id=${id}))`;
}

export function visibleReply<T extends { attachments: unknown }>(row: T): T {
  const value = row.attachments;
  if (
    !value ||
    typeof value !== 'object' ||
    (!('supportReply' in value) && !('supportBrowser' in value))
  )
    return row;
  const attachments =
    'supportFile' in value && typeof value.supportFile === 'string'
      ? { supportFile: value.supportFile }
      : null;
  return { ...row, attachments };
}
