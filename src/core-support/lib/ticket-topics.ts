import { saasTickets } from '../schema/support-tickets';
import type { TicketTopic } from './topic-contract';
import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';

import type { DbClient } from '@/server/db';

export async function topicsInstalled(db: DbClient) {
  const [row] = await db.execute<{ ready: boolean }>(
    sql`SELECT to_regclass('public.saas_support_topics') IS NOT NULL AS ready`
  );
  return row?.ready === true;
}

// The enclosing ticket query owns authorization. Unclassified tickets stay unclassified.
export function ticketTopic(installed: boolean) {
  return installed
    ? sql<TicketTopic | null>`(SELECT p.topic FROM public.saas_support_topics p WHERE p.ticket_id=${saasTickets.id})`
    : sql<null>`NULL`;
}
export async function readTopic(db: DbClient, id: string) {
  if (!(await topicsInstalled(db))) return null;
  const [result] = await db.execute<{ topic: TicketTopic }>(
    sql`SELECT topic FROM public.saas_support_topics WHERE ticket_id=${id} LIMIT 1`
  );
  return result?.topic ?? null;
}
export async function insertTopic(
  db: DbClient,
  id: string,
  topic: TicketTopic
) {
  if (!(await topicsInstalled(db)))
    throw new TRPCError({ code: 'PRECONDITION_FAILED' });
  await db.execute(
    sql`INSERT INTO public.saas_support_topics(ticket_id,topic) VALUES(${id},${topic})`
  );
}
