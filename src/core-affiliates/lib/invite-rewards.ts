import { lockInviteMember, memberInviteRules } from './member-invites';
import { TRPCError } from '@trpc/server';
import { eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

type Tx = DrizzleDBOrTx;
export type InviteAccount = { userId: string; organizationId: string };
const receipt = z
  .object({
    key: z.string().min(1).max(600),
    amountCents: z.number().int().positive().max(2147483647),
    currency: z.enum(['usd', 'eur']),
    paidAt: z.date(),
    refunded: z.boolean(),
  })
  .strict();
export interface InviteSettlement {
  // Resolve a single personal account, lock it, and reject transfers and holds.
  account(tx: Tx, userId: string): Promise<string>;
  // Find the earliest qualifying payment, including refunded receipts, or fail closed.
  payment(
    tx: Tx,
    friend: InviteAccount,
    since: Date,
    minimumCents: number
  ): Promise<z.infer<typeof receipt> | null>;
  // Dunning and paused renewals always count as paid.
  paid(tx: Tx, account: InviteAccount): Promise<boolean>;
  // Wallet changes must share this transaction and carry the reward ID.
  apply(
    tx: Tx,
    account: InviteAccount,
    amount: number,
    rewardId: string,
    reverse: boolean
  ): Promise<void>;
  // Runs once after the commit of a new reward, for example to tell the inviter.
  rewarded?(
    db: DrizzleDB,
    ownerId: string,
    reward: { tokens: number; days: number }
  ): Promise<void>;
}
function conflict(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Invite evidence requires review',
  });
}
export type InviteReader = Pick<InviteSettlement, 'account' | 'payment'>;
export type InviteReviewHold = 'attribution' | 'account' | 'receipt';

// Keep payment and ownership checks identical for settlement and the internal review.
// Only settlement serializes the inviter's monthly cap and can change balances.
export async function readInviteEvidence(
  tx: Tx,
  friendId: string,
  adapter: InviteReader,
  minimumCents: number,
  mode: 'settle' | ((stage: InviteReviewHold) => void)
) {
  const settling = mode === 'settle';
  const phase = settling ? null : mode;
  const [claim] = await tx.execute<{
    inviter_id: string;
    registration_id: string;
    claimed_at: string;
  }>(
    sql`SELECT inviter_id,registration_id,claimed_at::text AS claimed_at FROM public.saas_invite_claims WHERE friend_id=${friendId} AND NOT settled_elsewhere LIMIT 1 FOR SHARE`
  );
  if (!claim) return { state: 'missing' } as const;
  const claimedAt = z.coerce.date().parse(claim.claimed_at);
  // A surviving claim alone cannot overrule removed or conflicting first-touch evidence.
  const [touch] =
    await tx.execute(sql`SELECT a.id FROM public.saas_user_acquisitions a
      WHERE a.user_id=${friendId} AND a.utm_source='member-invite' AND a.ref_code IS NULL
      AND NOT EXISTS(SELECT 1 FROM public.saas_referrals r WHERE r.referred_user_id=a.user_id)
      LIMIT 1 FOR SHARE OF a`);
  if (!touch) conflict();
  const owner = claim.inviter_id;
  if (settling)
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'member-invite:' + owner},0))`
    );
  phase?.('account');
  const accounts = new Map<string, InviteAccount>();
  for (const userId of [owner, friendId].sort()) {
    const [fence] = await tx
      .select()
      .from(userWriteFences)
      .where(eq(userWriteFences.userId, userId))
      .limit(1)
      .for('share');
    if (!fence || fence.blockedAt) conflict();
    const lifecycle = await lockInviteMember(tx, userId);
    if (
      userId === friendId &&
      (lifecycle.registrationId !== claim.registration_id ||
        !lifecycle.registeredAt ||
        claimedAt.getTime() < lifecycle.registeredAt ||
        claimedAt.getTime() - lifecycle.registeredAt > 3600000)
    )
      conflict();
    const organizationId = z
      .string()
      .uuid()
      .parse(await adapter.account(tx, userId));
    accounts.set(userId, { userId, organizationId });
  }
  const inviter = accounts.get(owner),
    friend = accounts.get(friendId);
  if (!inviter || !friend || inviter.organizationId === friend.organizationId)
    conflict();
  const [reward] = await tx.execute<{
    id: string;
    receipt_hash: string;
    tokens: number;
    friend_tokens: number;
    reversed_at: Date | null;
    owner_org: string;
    friend_org: string;
  }>(
    sql`SELECT id,receipt_hash,tokens,friend_tokens,reversed_at,owner_org,friend_org FROM public.saas_invite_rewards WHERE friend_id=${friendId} LIMIT 1 FOR UPDATE`
  );
  if (reward?.reversed_at && settling) return { state: 'reversed' } as const;
  phase?.('receipt');
  const raw = await adapter.payment(tx, friend, claimedAt, minimumCents);
  if (!raw) {
    if (reward) conflict();
    return { state: 'waiting' } as const;
  }
  const paid = receipt.parse(raw);
  if (
    paid.paidAt < claimedAt ||
    paid.paidAt.getTime() > Date.now() ||
    paid.amountCents < minimumCents
  )
    conflict();
  const hash = createHash('sha256')
    .update(
      JSON.stringify([paid.key, paid.amountCents, paid.currency, paid.paidAt])
    )
    .digest('hex');
  if (
    reward &&
    (reward.receipt_hash !== hash ||
      reward.owner_org !== inviter.organizationId ||
      reward.friend_org !== friend.organizationId)
  )
    conflict();
  if (reward?.reversed_at) {
    if (!paid.refunded) conflict();
    return { state: 'reversed' } as const;
  }
  if (reward && !paid.refunded) return { state: 'duplicate' } as const;
  return {
    state: 'pending',
    reward,
    paid,
    inviter,
    friend,
    owner,
    hash,
  } as const;
}

export async function settleInvite(
  db: DrizzleDB,
  friendId: string,
  adapter: InviteSettlement
) {
  z.string().uuid().parse(friendId);
  const rules = memberInviteRules();
  if (!rules) return 'disabled';
  const given: { owner: string; tokens: number; days: number }[] = [];
  const state = await db.transaction(async (tx) => {
    const evidence = await readInviteEvidence(
      tx,
      friendId,
      adapter,
      rules.minimumCents,
      'settle'
    );
    if (evidence.state !== 'pending') return evidence.state;
    const { reward, paid, inviter, friend, owner, hash } = evidence;
    if (memberInviteRules() !== rules) conflict();
    const adjust = async (
      id: string,
      tokens: number,
      bonus: number,
      reverse: boolean
    ) => {
      if (tokens) await adapter.apply(tx, inviter, tokens, id, reverse);
      if (bonus) await adapter.apply(tx, friend, bonus, id, reverse);
      if (memberInviteRules() !== rules) conflict();
    };
    if (reward) {
      await adjust(reward.id, reward.tokens, reward.friend_tokens, true);
      await tx.execute(
        sql`UPDATE public.saas_invite_rewards SET reversed_at=clock_timestamp() WHERE id=${reward.id}`
      );
      return 'reversed';
    }
    const [count] = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM public.saas_invite_claims c JOIN public.saas_invite_rewards r USING(friend_id) WHERE c.inviter_id=${owner} AND r.kind<>'capped' AND r.awarded_at>=date_trunc('month',clock_timestamp(),'UTC') LIMIT 1`
    );
    if (!count) conflict();
    const capped = rules.monthlyCap > 0 && count.n >= rules.monthlyCap;
    const kind = capped
      ? 'capped'
      : (await adapter.paid(tx, inviter))
        ? 'paid'
        : 'free';
    const days = kind === 'free' ? rules.freeDays : 0;
    const tokens =
      kind === 'free'
        ? rules.freeTokens
        : kind === 'paid'
          ? rules.paidTokens
          : 0;
    const id = crypto.randomUUID();
    await tx.execute(sql`INSERT INTO public.saas_invite_rewards(id,friend_id,receipt_hash,kind,tokens,days,friend_tokens,owner_org,friend_org,reversed_at)
 VALUES(${id},${friendId},${hash},${kind},${tokens},${paid.refunded ? 0 : days},${rules.friendTokens},${inviter.organizationId},${friend.organizationId},${paid.refunded ? new Date().toISOString() : null}::timestamptz)`);
    if (memberInviteRules() !== rules) conflict();
    if (paid.refunded) return 'reversed';
    if (days) {
      const [saved] =
        await tx.execute(sql`INSERT INTO public.saas_invite_access(owner_id,organization_id,valid_until) VALUES(${owner},${inviter.organizationId},clock_timestamp()+make_interval(days=>${days}::integer))
 ON CONFLICT(owner_id) DO UPDATE SET valid_until=greatest(saas_invite_access.valid_until,clock_timestamp())+make_interval(days=>${days}::integer)
 WHERE saas_invite_access.organization_id=excluded.organization_id RETURNING owner_id`);
      if (!saved) conflict();
    }
    await adjust(id, tokens, rules.friendTokens, false);
    if (tokens || days) given.push({ owner, tokens, days });
    return kind;
  });
  for (const { owner, ...reward } of given)
    await adapter.rewarded?.(db, owner, reward);
  return state;
}
export async function inviteAccess(tx: Tx, account: InviteAccount) {
  const rules = memberInviteRules();
  if (!rules) return false;
  const [current] = await tx.execute(
    sql`SELECT owner_id FROM public.saas_invite_access WHERE owner_id=${account.userId} AND organization_id=${account.organizationId} AND valid_until>clock_timestamp() LIMIT 1 FOR SHARE`
  );
  if (!current) return false;
  await lockInviteMember(tx, account.userId);
  return memberInviteRules() === rules;
}

// Only IDs are scanned. Each award is re-read under its own locks and transaction.
export async function reconcileInvites(
  db: DrizzleDB,
  adapter: InviteSettlement
) {
  const rules = memberInviteRules();
  if (!rules) return { checked: 0, held: 0 };
  let after = '',
    checked = 0,
    held = 0;
  for (;;) {
    const claims = await db.execute<{ friend_id: string }>(
      sql`SELECT c.friend_id FROM public.saas_invite_claims c LEFT JOIN public.saas_invite_rewards r USING(friend_id) WHERE c.friend_id>${after} AND r.reversed_at IS NULL AND NOT c.settled_elsewhere ORDER BY c.friend_id LIMIT 100`
    );
    for (const row of claims) {
      if (memberInviteRules() !== rules) return { checked, held };
      after = row.friend_id;
      checked++;
      try {
        await settleInvite(db, after, adapter);
      } catch {
        held++;
      }
    }
    if (claims.length < 100) return { checked, held };
  }
}
