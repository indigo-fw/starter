import { supportChatConfig } from '../config';
import { sql } from 'drizzle-orm';

import type { DbClient } from '@/server/db';

async function installed(tx: DbClient) {
  const [row] = await tx.execute<{ ready: boolean }>(
    sql`SELECT to_regclass('public.saas_support_staff_alerts') IS NOT NULL AS ready`
  );
  return row?.ready === true;
}

// Claim under the ticket lock. A lost handoff leaves the reply visible in the inbox.
export async function claimStaffEmail(tx: DbClient, ticketId: string) {
  const minutes = supportChatConfig.staffEmailWindowMinutes;
  if (!minutes || !(await installed(tx))) return true;
  const claimed = await tx.execute(sql`
 INSERT INTO public.saas_support_staff_alerts AS a(ticket_id) VALUES(${ticketId})
 ON CONFLICT(ticket_id) DO UPDATE SET claimed_at=clock_timestamp()
 WHERE a.claimed_at<=clock_timestamp()-make_interval(mins=>${minutes}::integer)
 RETURNING ticket_id`);
  return claimed.length === 1;
}

export async function resetStaffEmail(tx: DbClient, ticketId: string) {
  if (await installed(tx))
    await tx.execute(
      sql`DELETE FROM public.saas_support_staff_alerts WHERE ticket_id=${ticketId}`
    );
}
