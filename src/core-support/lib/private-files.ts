import { saasTickets } from '../schema/support-tickets';
import { eligibleSupportStaff, isSupportStaff } from './staff-assignment';
import { selectedMembership } from './ticket-organization';
import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import type { AccountExportAssets } from '@/core/lib/analytics/account-export-archive';
import {
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import type { DbClient, DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { user } from '@/server/db/schema/auth';

export const fileTarget = z
  .object({ ticketId: z.string().uuid().optional(), staff: z.boolean() })
  .strict();
type Target = z.infer<typeof fileTarget>;
const extensions: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'text/plain': 'txt',
};
const mb = 1024 * 1024;
export function limitFor(mime: string) {
  if (!Object.hasOwn(extensions, mime)) return 0;
  return mb * (mime.startsWith('video/') ? 50 : mime === 'text/plain' ? 1 : 10);
}
const digest = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
function deny(): never {
  throw new TRPCError({
    code: 'NOT_FOUND',
    message: 'Support file unavailable',
  });
}
export async function filesInstalled(db: DbClient) {
  const [row] = await db.execute<{ ready: boolean }>(
    sql`SELECT to_regclass('public.saas_support_files') IS NOT NULL AS ready`
  );
  return row?.ready === true;
}
async function account(db: DbClient, actor: string) {
  const [owner] = await db
    .select({ id: user.id })
    .from(user)
    .where(
      and(
        eq(user.id, actor),
        eq(user.banned, false),
        sql`${user.isAnonymous} IS NOT TRUE`,
        userWritableCondition(actor)
      )
    )
    .limit(1);
  if (!owner) deny();
}
export async function authorizeSupportUpload(
  db: DbClient,
  actor: string,
  input: Target,
  selected?: string | null,
  lock = false
) {
  await account(db, actor);
  if (!input.ticketId) {
    if (input.staff) deny();
    return;
  }
  const [ticket] = await db
    .select({ userId: saasTickets.userId, status: saasTickets.status })
    .from(saasTickets)
    .where(
      and(
        eq(saasTickets.id, input.ticketId),
        input.staff
          ? undefined
          : eq(
              saasTickets.organizationId,
              selectedMembership(actor, selected, lock)
            ),
        userWritableCondition(sql`${saasTickets.userId}`)
      )
    )
    .limit(1);
  if (
    !ticket ||
    ticket.status === 'closed' ||
    (!input.staff && ticket.status === 'resolved')
  )
    deny();
  if (input.staff) {
    if (ticket.userId === actor || !(await isSupportStaff(db, actor))) deny();
  } else if (ticket.userId !== actor) deny();
}
export async function uploadSupportFile(
  db: DrizzleDB,
  actor: string,
  target: Target,
  bytes: Buffer,
  mime: string,
  selected?: string | null,
  verifyBrowser?: (tx: DrizzleDBOrTx) => Promise<void>
) {
  if (!bytes.length || bytes.length > limitFor(mime)) deny();
  return withUserWrite(db, actor, async (tx) => {
    await verifyBrowser?.(tx);
    await authorizeSupportUpload(tx, actor, target, selected, true);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'support-file:' + actor},0))`
    );
    const [usage] = await tx.execute<{ total: number; size: number }>(
      sql`SELECT count(*)::int AS total,COALESCE(sum(size_bytes),0)::float8 AS size FROM public.saas_support_files WHERE uploader_id=${actor} AND created_at>now()-interval '1 hour'`
    );
    if (!usage || usage.total >= 20 || usage.size + bytes.length > 100 * mb)
      throw new TRPCError({ code: 'TOO_MANY_REQUESTS' });
    const id = crypto.randomUUID();
    await tx.execute(sql`INSERT INTO public.saas_support_files(id,uploader_id,target_id,staff,mime,size_bytes,digest,content)
    VALUES(${id}::uuid,${actor},${target.ticketId ?? null},${target.staff},${mime},${bytes.length},${digest(bytes)},${bytes}::bytea)`);
    await verifyBrowser?.(tx);
    return { id };
  });
}

/** Caller has locked or just created the ticket. Claim only an upload for this exact action. */
export async function attachSupportFile(
  tx: DrizzleDBOrTx,
  id: string | undefined,
  actor: string,
  scope: Target,
  messageId: string
) {
  if (!id) return;
  await account(tx, actor);
  const [claim] = await tx.execute<{
    id: string;
  }>(sql`UPDATE public.saas_support_files f SET message_id=${messageId}
   FROM public.saas_ticket_messages m JOIN public.saas_tickets t ON m.ticket_id=t.id
   WHERE f.id=${id}::uuid AND f.uploader_id=${actor} AND f.staff=${scope.staff}
   AND f.target_id IS NOT DISTINCT FROM ${scope.ticketId ?? null}::text
   AND f.message_id IS NULL AND f.created_at>clock_timestamp()-interval '1 hour'
   AND m.id=${messageId} AND m.user_id=${actor} AND m.is_staff=f.staff
   AND (f.target_id=t.id OR (f.target_id IS NULL AND NOT f.staff AND t.source='form'))
   AND (f.staff OR t.user_id=${actor}) RETURNING f.id::text`);
  if (!claim) deny();
  await tx.execute(
    sql`UPDATE public.saas_ticket_messages SET attachments=jsonb_build_object('supportFile',${id}::text) WHERE id=${messageId}`
  );
}

export async function readSupportFile(
  db: DbClient,
  actor: string,
  id: string,
  selected?: string | null
) {
  return readFile(db, actor, id, false, selected);
}
// Only the authenticated account export may collect the owner's uploads across organizations.
async function readFile(
  db: DbClient,
  actor: string,
  id: string,
  ownerOnly: boolean,
  selected?: string | null
) {
  const personal = ownerOnly
    ? sql`t.user_id=${actor} AND NOT f.staff AND f.uploader_id=${actor}`
    : sql`t.user_id=${actor} AND t.organization_id=${selectedMembership(actor, selected)}`;
  const actorActive = sql`EXISTS (SELECT 1 FROM ${user} WHERE ${user.id}=${actor} AND ${user.isAnonymous} IS NOT TRUE AND ${user.banned}=false AND ${userWritableCondition(actor)})`;
  const staff = ownerOnly
    ? sql`false`
    : sql`EXISTS (SELECT 1 FROM ${user} WHERE ${user.id}=${actor} AND ${eligibleSupportStaff()})`;
  const [file] = await db.execute<{
    mime: string;
    digest: string;
    content: Buffer;
  }>(sql`SELECT f.mime,f.digest,f.content FROM public.saas_support_files f
 JOIN public.saas_ticket_messages m ON m.id=f.message_id AND m.attachments->>'supportFile'=f.id::text
 JOIN public.saas_tickets t ON t.id=m.ticket_id
 WHERE f.id=${id}::uuid AND ${actorActive} AND ((${personal}) OR (t.user_id<>${actor} AND ${staff}))
 AND (f.target_id IS NULL OR f.target_id=t.id) AND f.staff=m.is_staff
 AND (f.staff OR (m.user_id=t.user_id AND f.uploader_id=t.user_id))
 AND ${userWritableCondition(sql`t.user_id`)} LIMIT 1`);
  if (!file || !limitFor(file.mime) || digest(file.content) !== file.digest)
    deny();
  return { ...file, filename: 'support-' + id + '.' + extensions[file.mime] };
}
export async function exportSupportFiles(
  db: DrizzleDB,
  actor: string,
  assets: AccountExportAssets
) {
  if (!(await filesInstalled(db))) return;
  let after: string | undefined;
  for (;;) {
    const rows: { id: string; size: number; digest: string; mime: string }[] =
      await db.execute<{
        id: string;
        size: number;
        digest: string;
        mime: string;
      }>(sql`SELECT f.id::text,f.size_bytes AS size,f.digest,f.mime FROM public.saas_support_files f
    JOIN public.saas_ticket_messages m ON m.id=f.message_id
    JOIN public.saas_tickets t ON t.id=m.ticket_id
    WHERE t.user_id=${actor} AND f.uploader_id=${actor} AND NOT f.staff
    ${after ? sql`AND f.id>${after}::uuid` : sql``} ORDER BY f.id LIMIT 100`);
    for (const row of rows)
      await assets.add({
        path: 'support/' + row.id + '.' + extensions[row.mime],
        size: row.size,
        sha256: row.digest,
        async open() {
          const file = await readFile(db, actor, row.id, true);
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(file.content);
              controller.close();
            },
          });
        },
      });
    if (rows.length < 100) break;
    after = rows.at(-1)?.id;
  }
}
export async function expireSupportFiles(db: DrizzleDB) {
  if (await filesInstalled(db))
    await db.execute(
      sql`DELETE FROM public.saas_support_files WHERE id IN (SELECT id FROM public.saas_support_files WHERE message_id IS NULL AND created_at<=now()-interval '1 hour' ORDER BY created_at LIMIT 100) AND message_id IS NULL`
    );
}
