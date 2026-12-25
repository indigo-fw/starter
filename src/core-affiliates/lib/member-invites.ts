import { readInviteCode } from './invite-code';
import { organicTouch } from './organic-touch';
import { TRPCError } from '@trpc/server';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';

import { saasReferrals } from '@/core-affiliates/schema/affiliates';
import { saasUserAcquisitions } from '@/core-affiliates/schema/attributions';
import {
  withUserErasureWrite,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import {
  type BrowserIdentity,
  verifyCurrentBrowser,
} from '@/core/lib/auth/current-browser';
import { readUserLifecycle } from '@/core/lib/auth/user-lifecycle';
import { registerHook } from '@/core/lib/module/module-hooks';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

export const inviteCode = z
  .string()
  .max(24)
  .transform((value, ctx) => {
    const code = readInviteCode(value);
    if (code) return code;
    ctx.addIssue({ code: 'custom', message: 'Invalid invite code' });
    return z.NEVER;
  });
const token = z.number().int().min(0).max(10000);
export const inviteRules = z
  .object({
    freeDays: z.number().int().min(1).max(90),
    freeTokens: token,
    paidTokens: token,
    friendTokens: token,
    minimumCents: z.number().int().min(0).max(100000),
    monthlyCap: z.number().int().min(0).max(1000),
  })
  .strict();
export type InviteRules = z.infer<typeof inviteRules>;
const runtime = globalThis as typeof globalThis & {
  __indigoMemberInvites?: {
    rules: Readonly<InviteRules> | undefined;
    available: () => boolean;
  };
};
export function memberInviteRules() {
  const current = runtime.__indigoMemberInvites;
  return current?.rules && current.available() ? current.rules : undefined;
}
export function registerMemberInvites(
  db: DrizzleDB,
  input: InviteRules | null,
  available: () => boolean = () => true
) {
  const rules = input ? Object.freeze(inviteRules.parse(input)) : undefined;
  const registration = { rules, available };
  runtime.__indigoMemberInvites = registration;
  const removeExport = registerHook(
    'user.export',
    async (id, bundle) => {
      bundle.memberInvites = await exportInvites(db, id);
    },
    { id: 'core-affiliates.invites.export' }
  );
  const removeErase = registerHook(
    'user.anonymize.prepare',
    async (id) => eraseInvites(db, id),
    { id: 'core-affiliates.invites.erase' }
  );
  return () => {
    if (runtime.__indigoMemberInvites === registration)
      delete runtime.__indigoMemberInvites;
    removeExport();
    removeErase();
  };
}
function denied(): never {
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'Member invites unavailable',
  });
}
export async function lockInviteMember(tx: DrizzleDBOrTx, id: string) {
  const member = await readUserLifecycle(tx, id);
  if (member.anonymous || !member.registrationId || !member.registeredAt)
    denied();
  return member;
}
async function stats(tx: DrizzleDBOrTx, id: string) {
  const [row] = await tx.execute<{
    joined: number;
    rewarded: number;
    tokens: number;
    days: number;
  }>(sql`
 SELECT count(*)::int AS joined,count(r.id) FILTER(WHERE r.kind<>'capped' AND r.reversed_at IS NULL)::int AS rewarded,
 coalesce(sum(r.tokens) FILTER(WHERE r.reversed_at IS NULL),0)::int AS tokens,coalesce(sum(r.days),0)::int AS days
 FROM public.saas_invite_claims c LEFT JOIN public.saas_invite_rewards r USING(friend_id) WHERE c.inviter_id=${id} LIMIT 1`);
  return row;
}
async function exportInvites(db: DrizzleDB, id: string) {
  return db.transaction(async (tx) => {
    const [access] = await tx.execute<{ valid_until: Date }>(
      sql`SELECT valid_until FROM public.saas_invite_access WHERE owner_id=${id} LIMIT 1`
    );
    const [outbound] = await tx.execute<{ code: string; issued_at: Date }>(
      sql`SELECT code,issued_at FROM public.saas_member_invites WHERE owner_id=${id} LIMIT 1`
    );
    const [inbound] = await tx.execute<{
      claimed_at: Date;
      friend_tokens: number | null;
      reversed_at: Date | null;
    }>(
      sql`SELECT claimed_at,friend_tokens,reversed_at FROM public.saas_invite_claims LEFT JOIN public.saas_invite_rewards USING(friend_id) WHERE friend_id=${id} LIMIT 1`
    );
    return {
      access: access ?? null,
      outbound: outbound ?? null,
      inbound: inbound ?? null,
      totals: await stats(tx, id),
    };
  });
}
async function eraseInvites(db: DrizzleDB, id: string) {
  await withUserErasureWrite(db, id, async (tx) => {
    await tx.execute(
      sql`DELETE FROM public.saas_invite_claims WHERE friend_id=${id}`
    );
    await tx.execute(
      sql`DELETE FROM public.saas_member_invites WHERE owner_id=${id}`
    );
    await tx
      .delete(saasUserAcquisitions)
      .where(
        and(
          eq(saasUserAcquisitions.userId, id),
          eq(saasUserAcquisitions.utmSource, 'member-invite')
        )
      );
  });
}
export type InviteBrowser = Omit<BrowserIdentity, 'userId'>;
export function verifyInviteBrowser(
  tx: DrizzleDBOrTx,
  id: string,
  browser: InviteBrowser
) {
  return verifyCurrentBrowser(tx, { ...browser, userId: id }, denied);
}
export async function inviteOverview(
  db: DrizzleDB,
  id: string,
  browser?: InviteBrowser
) {
  const rules = memberInviteRules();
  if (!rules) return null;
  return db.transaction(async (tx) => {
    const member = await readUserLifecycle(tx, id);
    if (member.anonymous || !member.registeredAt) return null;
    const [link] = await tx.execute<{ code: string }>(
      sql`SELECT code FROM public.saas_member_invites WHERE owner_id=${id} LIMIT 1`
    );
    const totals = await stats(tx, id);
    await lockInviteMember(tx, id);
    if (browser) await verifyInviteBrowser(tx, id, browser);
    if (memberInviteRules() !== rules) return null;
    return { owner: id, code: link?.code ?? null, rules, totals };
  });
}
export async function issueInvite(
  db: DrizzleDB,
  id: string,
  previous: string | null,
  browser?: InviteBrowser
) {
  const rules = memberInviteRules();
  if (!rules) denied();
  return withUserWrite(db, id, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'member-invite:' + id},0))`
    );
    await lockInviteMember(tx, id);
    if (browser) await verifyInviteBrowser(tx, id, browser);
    const [current] = await tx.execute<{ code: string }>(
      sql`SELECT code FROM public.saas_member_invites WHERE owner_id=${id} LIMIT 1 FOR UPDATE`
    );
    if (browser && current && !previous)
      await verifyInviteBrowser(tx, id, browser);
    if (rules !== memberInviteRules()) denied();
    if (current && !previous) return current.code;
    if ((current?.code ?? null) !== previous)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Refresh the invite link',
      });
    const code = randomBytes(18).toString('base64url');
    if (current)
      await tx.execute(
        sql`UPDATE public.saas_member_invites SET code=${code},issued_at=clock_timestamp() WHERE owner_id=${id}`
      );
    else
      await tx.execute(
        sql`INSERT INTO public.saas_member_invites(owner_id,code) VALUES (${id},${code})`
      );
    if (browser) await verifyInviteBrowser(tx, id, browser);
    if (rules !== memberInviteRules()) denied();
    return code;
  });
}
// Same response for stale links, self-invites, ineligible users and successful claims.
export async function claimInvite(
  db: DrizzleDB,
  id: string,
  raw: string,
  browser?: InviteBrowser
) {
  const rules = memberInviteRules();
  if (!rules) return { pending: false };
  const code = inviteCode.parse(raw);
  return withUserWrite(db, id, async (tx) => {
    const member = await readUserLifecycle(tx, id);
    if (browser) await verifyInviteBrowser(tx, id, browser);
    // An account copied from another application is not a new friend.
    if (member.origin !== 'native') return { pending: false };
    if (member.anonymous) return { pending: true };
    if (
      !member.registeredAt ||
      !member.registrationId ||
      Date.now() - member.registeredAt > 3600000
    )
      return { pending: false };
    const [link] = await tx.execute<{ owner_id: string }>(
      sql`SELECT owner_id FROM public.saas_member_invites WHERE code=${code} AND owner_id<>${id} AND issued_at <= ${new Date(member.registeredAt).toISOString()}::timestamptz LIMIT 1 FOR SHARE`
    );
    if (!link) return { pending: false };
    await tx
      .insert(userWriteFences)
      .values({ userId: link.owner_id })
      .onConflictDoNothing();
    const [guard] = await tx
      .select()
      .from(userWriteFences)
      .where(eq(userWriteFences.userId, link.owner_id))
      .limit(1)
      .for('share');
    if (!guard || guard.blockedAt) return { pending: false };
    const [owner] = await tx
      .select({ id: user.id })
      .from(user)
      .where(
        and(
          eq(user.id, link.owner_id),
          isNotNull(user.identityOrigin),
          eq(user.isAnonymous, false),
          eq(user.banned, false)
        )
      )
      .limit(1)
      .for('share');
    if (!owner) return { pending: false };
    const [partner] = await tx
      .select({ id: saasReferrals.id })
      .from(saasReferrals)
      .where(eq(saasReferrals.referredUserId, id))
      .limit(1);
    if (partner) return { pending: false };
    let [won] = await tx
      .insert(saasUserAcquisitions)
      .values({ userId: id, utmSource: 'member-invite' })
      .onConflictDoNothing({ target: saasUserAcquisitions.userId })
      .returning({ id: saasUserAcquisitions.id });
    // An ordinary visit before the invitation must not cost either member the reward.
    if (!won)
      [won] = await tx
        .update(saasUserAcquisitions)
        .set({
          utmSource: 'member-invite',
          utmMedium: null,
          utmCampaign: null,
          extra: null,
          capturedAt: new Date(),
        })
        .where(organicTouch(id))
        .returning({ id: saasUserAcquisitions.id });
    if (won)
      await tx.execute(
        sql`INSERT INTO public.saas_invite_claims(friend_id,inviter_id,registration_id) VALUES(${id},${link.owner_id},${member.registrationId})`
      );
    if (browser) await verifyInviteBrowser(tx, id, browser);
    if (rules !== memberInviteRules()) denied();
    return { pending: false };
  });
}
