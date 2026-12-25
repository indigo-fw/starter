import { TRPCError } from '@trpc/server';
import { and, eq, gt, sql } from 'drizzle-orm';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

import {
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { isDisposableEmail } from '@/core/lib/auth/disposable-email';
import { isGuestAddress } from '@/core/lib/auth/guest-address';
import { invalidateUserSessions } from '@/core/lib/auth/session-invalidation';
import { requireRecentSession } from '@/core/lib/auth/session-policy';
import { isAnonymizedAddress } from '@/core/lib/email/transport';
import { runHook } from '@/core/lib/module/module-hooks';
import type { DbClient, DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { account, session, user, verification } from '@/server/db/schema/auth';

const address = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .email()
  .refine(
    (email) =>
      !isGuestAddress(email) &&
      !isAnonymizedAddress(email) &&
      !isDisposableEmail(email)
  );
const proof = z
  .string()
  .trim()
  .regex(/^[0-9]{10}$/);
const base = z.object({
  browserId: z.string().min(1).max(200),
  newEmail: address,
});
export const inboxInput = z.discriminatedUnion('action', [
  base
    .extend({
      action: z.literal('request'),
      currentPassword: z.string().min(1).max(200),
    })
    .strict(),
  base
    .extend({
      action: z.literal('confirm'),
      requestId: z.string().uuid(),
      currentCode: proof.optional(),
      newCode: proof,
    })
    .strict(),
]);
const mail = base
  .extend({
    owner: z.string().uuid(),
    requestId: z.string().uuid(),
    destination: z.enum(['current', 'new']),
  })
  .strict();
export type InboxJob = z.infer<typeof mail>;
const state = z.object({
  requestId: z.string().uuid(),
  binding: z.string().length(64),
  tries: z.number().int().min(0).max(4),
});
const now = sql`(clock_timestamp() AT TIME ZONE 'UTC')`;
function refused(): never {
  throw new TRPCError({
    code: 'BAD_REQUEST',
    message: 'Unable to change email',
  });
}
function mac(parts: unknown[]) {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) refused();
  return createHmac('sha256', secret)
    .update(JSON.stringify(['indigo.change-inbox.v1', ...parts]))
    .digest();
}
function rowId(owner: string, kind: string) {
  return mac([kind, owner]).toString('hex');
}
function code(binding: string, to: 'current' | 'new') {
  return (mac(['proof', binding, to]).readUIntBE(0, 6) % 10000000000)
    .toString()
    .padStart(10, '0');
}
function matches(value: string | undefined, expected: string) {
  return !!value && timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}
async function identity(tx: DbClient, owner: string, browserId: string) {
  const rows = await tx
    .select({
      email: user.email,
      verified: user.emailVerified,
      credential: account.id,
      accountId: account.accountId,
      hash: account.password,
      role: user.role,
      provider: account.providerId,
    })
    .from(user)
    .innerJoin(account, eq(account.userId, user.id))
    .innerJoin(
      session,
      and(
        eq(session.userId, user.id),
        eq(session.id, browserId),
        gt(session.expiresAt, now)
      )
    )
    .where(
      and(
        eq(user.id, owner),
        eq(user.banned, false),
        sql`${user.isAnonymous} is not true`,
        userWritableCondition(owner)
      )
    )
    .limit(2);
  const current = rows[0];
  // A linked provider can continue to sign in with the former address.
  if (
    rows.length !== 1 ||
    !current?.hash ||
    current.provider !== 'credential' ||
    !address.safeParse(current.email).success
  )
    refused();
  return { ...current, hash: current.hash };
}
type Current = Awaited<ReturnType<typeof identity>>;
type Target = Omit<InboxJob, 'destination'>;
function binding(current: Current, target: Target) {
  return mac([
    'binding',
    target.owner,
    target.browserId,
    target.newEmail,
    target.requestId,
    current.email,
    current.verified,
    current.role,
    current.credential,
    current.accountId,
    current.hash,
  ]).toString('hex');
}
async function available(tx: DbClient, target: Target) {
  const [existing] = await tx
    .select({ id: user.id })
    .from(user)
    .where(sql`lower(${user.email})=${target.newEmail}`)
    .limit(1);
  return !existing;
}
function live(target: Target) {
  return and(
    eq(verification.id, rowId(target.owner, 'pending')),
    eq(verification.identifier, 'inbox-change'),
    gt(verification.expiresAt, now)
  );
}
async function pending(tx: DbClient, current: Current, target: Target) {
  const [row] = await tx
    .select({ value: verification.value })
    .from(verification)
    .where(live(target))
    .limit(1);
  if (!row) return;
  const item = state.parse(JSON.parse(row.value));
  if (
    item.requestId === target.requestId &&
    item.binding === binding(current, target) &&
    (await available(tx, target))
  )
    return item;
}

// A retry carries neither code nor arbitrary HTML. Resolve the original
// recipient and both credentials again immediately before dispatch.
export async function inboxLetter(db: DrizzleDB, raw: unknown) {
  const parsed = mail.safeParse(raw);
  if (!parsed.success) return null;
  const job = parsed.data;
  try {
    const current = await identity(db, job.owner, job.browserId);
    if (!current.verified && job.destination === 'current') return null;
    const item = await pending(db, current, job);
    if (!item) return null;
    const old = job.destination === 'current';
    const digits = code(item.binding, job.destination);
    return {
      to: old ? current.email : job.newEmail,
      subject: 'Confirm your email change',
      html:
        '<p>Your ' +
        (old ? 'current' : 'new') +
        ' email code is <strong>' +
        digits +
        '</strong>.</p><p>Enter it only in the profile where you requested this change. It expires in 10 minutes. Never share this code. If you did not request this, ignore this email.</p>',
    };
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'BAD_REQUEST') return null;
    throw error;
  }
}

async function reserve(tx: DrizzleDBOrTx, owner: string) {
  const id = rowId(owner, 'quota');
  const [row] = await tx
    .select({ value: verification.value })
    .from(verification)
    .where(
      and(
        eq(verification.id, id),
        eq(verification.identifier, 'inbox-quota'),
        gt(verification.expiresAt, now)
      )
    )
    .limit(1);
  if (row) {
    const count = Number(row.value);
    if (!Number.isInteger(count) || count >= 5)
      throw new TRPCError({ code: 'TOO_MANY_REQUESTS' });
    await tx
      .update(verification)
      .set({ value: String(count + 1) })
      .where(eq(verification.id, id));
  } else {
    const data = {
      identifier: 'inbox-quota',
      value: '1',
      expiresAt: sql`${now}+interval '15 minutes'`,
    };
    await tx
      .insert(verification)
      .values({ id, ...data })
      .onConflictDoUpdate({ target: verification.id, set: data });
  }
}

export async function changeInbox(
  db: DrizzleDB,
  owner: string,
  input: z.infer<typeof inboxInput>,
  deps: {
    lock: (tx: DrizzleDBOrTx) => Promise<void>;
    verify: (args: { password: string; hash: string }) => Promise<boolean>;
    deliver: (job: InboxJob) => Promise<void>;
  }
) {
  try {
    const result = await withUserWrite(db, owner, async (tx) => {
      await deps.lock(tx);
      await requireRecentSession(owner, input.browserId, tx);
      const current = await identity(tx, owner, input.browserId);
      await tx
        .select({ id: account.id })
        .from(account)
        .where(eq(account.id, current.credential))
        .for('update');
      const locked = await identity(tx, owner, input.browserId);
      const target = {
        owner,
        browserId: input.browserId,
        newEmail: input.newEmail,
        requestId: input.action === 'request' ? randomUUID() : input.requestId,
      };
      if (binding(current, target) !== binding(locked, target)) refused();
      if (input.action === 'request') {
        await reserve(tx, owner);
        // Return rather than throw on bad credentials so failed attempts count.
        if (
          !(await deps.verify({
            password: input.currentPassword,
            hash: current.hash,
          })) ||
          !(await available(tx, target))
        )
          return null;
        const data = {
          identifier: 'inbox-change',
          value: JSON.stringify({
            requestId: target.requestId,
            binding: binding(current, target),
            tries: 0,
          }),
          expiresAt: sql`${now}+interval '10 minutes'`,
        };
        await tx
          .insert(verification)
          .values({ id: rowId(owner, 'pending'), ...data })
          .onConflictDoUpdate({ target: verification.id, set: data });
        return { step: 'confirm' as const, target, verified: current.verified };
      }
      const item = await pending(tx, current, target);
      if (!item) return null;
      const ok =
        matches(input.newCode, code(item.binding, 'new')) &&
        (current.verified
          ? matches(input.currentCode, code(item.binding, 'current'))
          : input.currentCode === undefined);
      if (!ok) {
        if (item.tries >= 4) await tx.delete(verification).where(live(target));
        else
          await tx
            .update(verification)
            .set({ value: JSON.stringify({ ...item, tries: item.tries + 1 }) })
            .where(live(target));
        return null;
      }
      const [consumed] = await tx
        .delete(verification)
        .where(live(target))
        .returning({ id: verification.id });
      if (!consumed) refused();
      await tx
        .update(user)
        .set({
          email: target.newEmail,
          emailVerified: true,
          updatedAt: new Date(),
        })
        .where(eq(user.id, owner));
      if (current.accountId === current.email)
        await tx
          .update(account)
          .set({ accountId: target.newEmail, updatedAt: new Date() })
          .where(
            and(eq(account.id, current.credential), eq(account.userId, owner))
          );
      await tx
        .delete(verification)
        .where(
          and(
            eq(verification.value, owner),
            sql`${verification.identifier} like 'reset-password:%'`
          )
        );
      await tx.delete(session).where(eq(session.userId, owner));
      return { step: 'done' as const, previousEmail: current.email };
    });
    if (!result) refused();
    if (result.step === 'done') {
      await invalidateUserSessions(owner);
      await runHook('user.emailChanged', owner, result.previousEmail);
      return { step: result.step };
    }
    if (result.verified)
      await deps.deliver({ ...result.target, destination: 'current' });
    await deps.deliver({ ...result.target, destination: 'new' });
    return {
      step: result.step,
      requestId: result.target.requestId,
      verified: result.verified,
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    // Database / provider messages can contain private values.
    refused();
  }
}
