import { saasTicketMessages, saasTickets } from '../schema/support-tickets';
import { canReadFollowUps } from './follow-ups';
import { recordUnread } from './ticket-reads';
import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import {
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { Role } from '@/core/policy';
import type { DbClient, DrizzleDB } from '@/server/db';

type Staff = Parameters<typeof canReadFollowUps>[1];
const uuid = z
  .string()
  .uuid()
  .transform((raw) => raw.toLowerCase());
export const outboundRecipient = z.strictObject({ userId: uuid });
const previewed = outboundRecipient.extend({
  recipientCheck: z.string().regex(/^[0-9a-f]{64}$/),
});
const version = previewed.extend({ expected: uuid });
const text = {
  subject: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^[^\r\n]+$/),
  body: z.string().trim().min(1).max(5000),
};
export const outboundChange = z.discriminatedUnion('action', [
  version.extend({ action: z.literal('discard') }),
  previewed.extend({
    action: z.literal('save'),
    expected: uuid.nullable(),
    ...text,
  }),
  version.extend({
    action: z.literal('send'),
    confirm: z.literal(true),
    ...text,
  }),
]);
type Draft = {
  revision: string;
  subject: string;
  body: string;
  author: string;
  editor: string;
};
type Target = { organization: string; registration: string; name: string };

function deny(): never {
  throw new TRPCError({ code: 'FORBIDDEN' });
}
function stale(): never {
  throw new TRPCError({
    code: 'CONFLICT',
    message: 'Check the recipient and current draft before continuing.',
  });
}
export async function outboundAvailable(tx: DbClient) {
  if (process.env.INDIGO_SUPPORT_OUTBOUND_DRAFTS === 'false') return false;
  const [row] = await tx.execute<{ ok: boolean }>(
    sql`SELECT to_regclass('public.saas_support_outbound_drafts') IS NOT NULL AS ok LIMIT 1`
  );
  return row?.ok === true;
}
async function target(tx: DbClient, ctx: Staff, uid: string) {
  if (
    uid === ctx.session.user.id ||
    !(await canReadFollowUps(tx, ctx, true)) ||
    !(await outboundAvailable(tx))
  )
    deny();
  // No choice of a first membership and no addressing by email.
  const accounts =
    await tx.execute<Target>(sql`SELECT u.name,u.registration_id::text registration,m.organization_id organization
 FROM public."user" u JOIN public.member m ON m.user_id=u.id
 WHERE u.id=${uid} AND u.is_anonymous=false AND u.registration_id IS NOT NULL AND u.identity_origin IS NOT NULL
 AND u.email_verified AND u.banned=false AND u.role=${Role.USER} AND ${userWritableCondition(uid)}
 AND m.role='owner' AND NOT EXISTS(SELECT 1 FROM public.member other WHERE other.id<>m.id AND (other.user_id=u.id OR other.organization_id=m.organization_id))
 LIMIT 2 FOR SHARE OF u,m`);
  const account = accounts[0];
  if (!account || accounts.length !== 1) deny();
  return account;
}

function recipientCheck(uid: string, account: Target) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        uid,
        account.organization,
        account.registration,
        account.name,
      ])
    )
    .digest('hex');
}
async function current(tx: DbClient, uid: string, account: Target) {
  const [row] = await tx.execute<
    Draft & Target
  >(sql`SELECT revision::text,organization_id AS organization,registration_id::text AS registration,
 subject,body,drafted_by_id AS author,edited_by_id AS editor FROM public.saas_support_outbound_drafts WHERE user_id=${uid} LIMIT 1 FOR UPDATE`);
  if (
    row &&
    (row.organization !== account.organization ||
      row.registration !== account.registration)
  )
    stale();
  return row;
}
export async function readOutbound(
  db: DrizzleDB,
  ctx: Staff,
  raw: z.input<typeof outboundRecipient>
) {
  const { userId } = outboundRecipient.parse(raw);
  return db.transaction(async (tx) => {
    const account = await target(tx, ctx, userId);
    const draft = await current(tx, userId, account);
    return {
      userId,
      name: account.name,
      recipientCheck: recipientCheck(userId, account),
      draft: draft
        ? { subject: draft.subject, body: draft.body, revision: draft.revision }
        : null,
    };
  });
}
export async function changeOutbound(
  db: DrizzleDB,
  ctx: Staff,
  raw: z.input<typeof outboundChange>
) {
  const input = outboundChange.parse(raw),
    uid = input.userId,
    actor = ctx.session.user.id;
  const preview = await db.transaction((tx) => target(tx, ctx, uid));
  if (recipientCheck(uid, preview) !== input.recipientCheck) stale();
  return withUserWrite(db, uid, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('support-outbound'),hashtext(${uid}))`
    );
    // Coordinate authorship with staff erasure as well as the recipient's fence.
    await tx.execute(sql`SELECT public.indigo_assert_user_writable(${actor})`);
    const account = await target(tx, ctx, uid);
    if (recipientCheck(uid, account) !== input.recipientCheck) stale();
    const draft = await current(tx, uid, account);
    if ((draft?.revision ?? null) !== input.expected) stale();
    if (input.action === 'save') {
      const revision = crypto.randomUUID();
      await tx.execute(sql`INSERT INTO public.saas_support_outbound_drafts(user_id,organization_id,registration_id,revision,drafted_by_id,edited_by_id,subject,body)
    VALUES(${uid},${account.organization},${account.registration},${revision},${actor},${actor},${input.subject},${input.body})
    ON CONFLICT(user_id) DO UPDATE SET revision=excluded.revision,edited_by_id=excluded.edited_by_id,subject=excluded.subject,body=excluded.body`);
      return { action: input.action, revision } as const;
    }
    if (!draft) stale();
    const removed = await tx.execute(
      sql`DELETE FROM public.saas_support_outbound_drafts WHERE user_id=${uid} AND revision=${input.expected} RETURNING user_id`
    );
    if (removed.length !== 1) stale();
    if (input.action === 'discard') return { action: input.action } as const;
    if (draft.subject !== input.subject || draft.body !== input.body) stale();
    const [rate] = await tx.execute<{ total: number }>(
      sql`SELECT count(*)::int AS total FROM public.saas_tickets WHERE user_id=${uid} AND source='staff_outbound' AND created_at>=(clock_timestamp() AT TIME ZONE 'UTC')-interval '1 hour'`
    );
    if (!rate || rate.total >= 10)
      throw new TRPCError({ code: 'TOO_MANY_REQUESTS' });
    for (const staff of new Set([draft.author, draft.editor])) {
      const [available] = await tx.execute(
        sql`SELECT 1 FROM public."user" u WHERE u.id=${staff} AND ${userWritableCondition(staff)} LIMIT 1 FOR SHARE`
      );
      if (!available) stale();
      await tx.execute(
        sql`SELECT public.indigo_assert_user_writable(${staff})`
      );
    }
    const id = crypto.randomUUID(),
      messageId = crypto.randomUUID();
    await tx.insert(saasTickets).values({
      id,
      organizationId: account.organization,
      userId: uid,
      subject: draft.subject,
      source: 'staff_outbound',
      assignedTo: actor,
      status: 'awaiting_user',
    });
    await tx.insert(saasTicketMessages).values({
      id: messageId,
      ticketId: id,
      userId: actor,
      isStaff: true,
      body: draft.body,
    });
    await tx.execute(
      sql`INSERT INTO public.saas_support_reply_authorship(message_id,revision,drafted_by_id,edited_by_id) VALUES(${messageId},${draft.revision},${draft.author},${draft.editor})`
    );
    await recordUnread(tx, id, messageId);
    return {
      action: input.action,
      ticketId: id,
      messageId,
      organizationId: account.organization,
      subject: draft.subject,
      body: draft.body,
    } as const;
  });
}

// Return only summaries of the eligible drafts. Opening and sending recheck the account.
export const outboundPage = z.strictObject({
  after: uuid.optional(),
  refresh: z.uuidv4().optional(),
});
export async function listOutbound(
  db: DrizzleDB,
  ctx: Staff,
  raw: z.input<typeof outboundPage> = {}
) {
  const { after } = outboundPage.parse(raw);
  return db.transaction(async (tx) => {
    if (
      !(await canReadFollowUps(tx, ctx, true)) ||
      !(await outboundAvailable(tx))
    )
      deny();
    const rows = await tx.execute<{
      userId: string;
      subject: string;
    }>(sql`SELECT d.user_id AS "userId",d.subject
  FROM public.saas_support_outbound_drafts d JOIN public."user" u ON u.id=d.user_id AND u.registration_id=d.registration_id
  JOIN public.member m ON m.user_id=d.user_id AND m.organization_id=d.organization_id AND m.role='owner'
  WHERE u.id<>${ctx.session.user.id} AND u.is_anonymous=false AND u.identity_origin IS NOT NULL AND u.email_verified AND u.banned=false
  AND u.role=${Role.USER} AND ${userWritableCondition(sql`u.id`)}
  AND NOT EXISTS(SELECT 1 FROM public.member other WHERE other.id<>m.id AND (other.user_id=u.id OR other.organization_id=m.organization_id))
  AND d.user_id>${after ?? ''} ORDER BY d.user_id LIMIT 21`);
    return {
      items: rows
        .slice(0, 20)
        .map(({ userId, subject }) => ({ userId, subject })),
      next: rows.length > 20 ? rows[19]?.userId : null,
    };
  });
}
