import { saasTickets } from '../schema/support-tickets';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import type { DbClient } from '@/server/db';

export const ticketRead = z.strictObject({
  ticketId: z.string().uuid(),
  messageId: z.string().min(1).max(200),
});

export async function readsInstalled(db: DbClient) {
  const [row] = await db.execute<{ ready: boolean }>(
    sql`SELECT to_regclass('public.saas_support_unread') IS NOT NULL AS ready`
  );
  return row?.ready === true;
}

// Called inside the write transaction, after a native message was actually inserted.
// No importer, receipt replay, status change or notification can create a marker.
export async function recordUnread(
  db: DbClient,
  ticketId: string,
  messageId: string
) {
  if (!(await readsInstalled(db))) return;
  const [result] = await db.execute<{
    id: string;
  }>(sql`INSERT INTO public.saas_support_unread(ticket_id,message_id,for_staff)
 SELECT m.ticket_id,m.id,NOT m.is_staff FROM public.saas_ticket_messages m WHERE m.ticket_id=${ticketId} AND m.id=${messageId}
 ON CONFLICT(ticket_id) DO UPDATE SET message_id=excluded.message_id,for_staff=excluded.for_staff
 RETURNING ticket_id AS id`);
  if (!result) throw Error('Missing ticket message');
}

export function unreadFor(staff: boolean) {
  return sql<boolean>`EXISTS(SELECT 1 FROM public.saas_support_unread r WHERE r.ticket_id=${saasTickets.id} AND r.for_staff=${staff})`;
}

export async function pendingRead(
  db: DbClient,
  id: string,
  staff: boolean,
  latest?: string
) {
  if (!latest || !(await readsInstalled(db))) return null;
  const [row] = await db.execute<{ id: string }>(
    sql`SELECT message_id AS id FROM public.saas_support_unread WHERE ticket_id=${id} AND for_staff=${staff} AND message_id=${latest} LIMIT 1`
  );
  return row?.id ?? null;
}

// The caller holds the authorized ticket lock. Never clear a newer message.
export async function acknowledge(
  db: DbClient,
  input: z.infer<typeof ticketRead>,
  staff: boolean
) {
  if (!(await readsInstalled(db))) return { changed: false };
  const result = await db.execute(
    sql`DELETE FROM public.saas_support_unread WHERE ticket_id=${input.ticketId} AND message_id=${input.messageId} AND for_staff=${staff} RETURNING ticket_id`
  );
  return { changed: result.length === 1 };
}

export async function inboxSummary(db: DbClient, owner: string, org: string) {
  const [row] = await db.execute<{
    total: number;
    revision: string | null;
  }>(sql`SELECT count(*)::int AS total,
 encode(sha256(convert_to(string_agg(r.message_id,',' ORDER BY r.ticket_id),'UTF8')),'hex') AS revision
 FROM public.saas_support_unread r JOIN public.saas_tickets t ON t.id=r.ticket_id
 WHERE t.user_id=${owner} AND t.organization_id=${org} AND NOT r.for_staff`);
  return row ?? { total: 0, revision: null };
}

export async function clearInbox(
  db: DbClient,
  owner: string,
  org: string,
  revision: string
) {
  if (!(await readsInstalled(db))) return { changed: 0 };
  // Use one statement snapshot and compare each ID in the DELETE as well.
  const removed = await db.execute(sql`WITH pending AS MATERIALIZED (
 SELECT r.ticket_id,r.message_id FROM public.saas_support_unread r JOIN public.saas_tickets t ON t.id=r.ticket_id
 WHERE t.user_id=${owner} AND t.organization_id=${org} AND NOT r.for_staff
 ), observed AS (SELECT encode(sha256(convert_to(string_agg(message_id,',' ORDER BY ticket_id),'UTF8')),'hex') AS revision FROM pending)
 DELETE FROM public.saas_support_unread r USING pending p, observed o WHERE o.revision=${revision}
 AND r.ticket_id=p.ticket_id AND r.message_id=p.message_id AND NOT r.for_staff RETURNING r.ticket_id`);
  return { changed: removed.length };
}

// Only assignable customer threads belong to the shared desk. Keep personal
// tickets and owners undergoing erasure out of the team-wide action.
function teamPending(actor: string) {
  return sql`SELECT r.ticket_id,r.message_id FROM public.saas_support_unread r JOIN public.saas_tickets t ON t.id=r.ticket_id
 WHERE r.for_staff AND t.user_id<>${actor} AND ${userWritableCondition(sql`t.user_id`)}`;
}
const teamRevision = sql`encode(sha256(convert_to(string_agg(message_id,',' ORDER BY ticket_id),'UTF8')),'hex')`;

export function teamUnread(actor: string) {
  return sql<boolean>`EXISTS(SELECT 1 FROM (${teamPending(actor)}) AS pending WHERE pending.ticket_id=${saasTickets.id})`;
}

export async function teamInbox(db: DbClient, actor: string) {
  const [row] = await db.execute<{
    total: number;
    revision: string | null;
  }>(sql`WITH pending AS (${teamPending(actor)})
 SELECT count(*)::int AS total,${teamRevision} AS revision FROM pending`);
  return row ?? { total: 0, revision: null };
}

export async function clearTeamInbox(
  db: DbClient,
  actor: string,
  revision: string
) {
  const removed =
    await db.execute(sql`WITH pending AS MATERIALIZED (${teamPending(actor)}), observed AS
 (SELECT count(*)::int AS total,${teamRevision} AS revision FROM pending)
 DELETE FROM public.saas_support_unread r USING pending p, observed o WHERE o.revision=${revision}
 AND r.ticket_id=p.ticket_id AND r.message_id=p.message_id AND r.for_staff RETURNING o.total`);
  const [row] = removed;
  return row?.total === removed.length ? removed.length : 0;
}
