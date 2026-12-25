import {
  addKey,
  assertion,
  challenge,
  confirmKey,
  keyId,
  listKeys,
  registration,
} from './passkeys';
import { digest, enrollment, generateRecovery, matchStep } from './proofs';
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';

import {
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { Policy, ROLES } from '@/core/policy';
import type { DbClient, DrizzleDB, DrizzleDBOrTx } from '@/server/db';

export type Primary = { userId: string; sessionId: string };
export type Settings = { key: string; issuer: string; origin: string };
export type Browser = Primary & Settings & { device?: string };
type Snapshot = {
  role: string;
  email: string;
  guest: boolean;
  imported: boolean;
  disposition: string | null;
  enrolled: boolean;
  recovering: boolean;
  purpose: string | null;
  age: number | null;
  remembered: boolean;
};
export const request = z
  .discriminatedUnion('action', [
    z.object({ action: z.literal('status') }),
    z.object({ action: z.literal('setup') }),
    z.object({
      action: z.literal('cancelSetup'),
      id: z.string().regex(/^[0-9a-f]{64}$/),
    }),
    z.object({
      action: z.literal('enroll'),
      code: z.string().regex(/^\d{6}$/),
    }),
    z.object({
      action: z.literal('verify'),
      code: z.string().regex(/^\d{6}$/),
      remember: z.boolean(),
    }),
    z.object({
      action: z.literal('recover'),
      code: z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[0-9a-f]{24}$/),
    }),
    z.object({ action: z.literal('rotate') }),
    z.object({ action: z.literal('forget') }),
    z.object({ action: z.literal('disable') }),
    z.object({ action: z.literal('register') }),
    z.object({ action: z.literal('authenticate') }),
    z.object({
      action: z.literal('addKey'),
      response: registration,
      label: z.string().trim().min(1).max(60),
    }),
    z.object({ action: z.literal('removeKey'), id: keyId }),
    z.object({
      action: z.literal('confirmKey'),
      response: assertion,
      remember: z.boolean(),
    }),
  ])
  .and(z.object({ browserId: z.string().min(1).max(200).optional() }));
export type Command = z.infer<typeof request>;
async function snapshot(db: DbClient, c: Browser, lock = false) {
  const hash =
    c.device && /^[A-Za-z0-9_-]{43}$/.test(c.device)
      ? digest(c.key, c.userId, 'device', c.device)
      : null;
  if (lock) {
    // Re-read grants in a new statement after waiting for any concurrent change.
    await db.execute(
      sql`SELECT id FROM "user" WHERE id=${c.userId} FOR UPDATE`
    );
  }
  const [row] = await db.execute<Snapshot>(sql`
 SELECT u.role,u.email,coalesce(u.is_anonymous,false) AS guest,
 -- A staged UUIDv5 can precede its lifecycle. Missing origin must never bypass import review.
 (coalesce(u.identity_origin='imported',false) OR (u.identity_origin IS NULL AND substring(u.id,15,1)='5')) AS imported,i.disposition,
 f.secret IS NOT NULL AS enrolled,coalesce(f.recovering,false) AS recovering,
 g.purpose,extract(epoch from clock_timestamp()-g.issued_at)::float8 AS age,
 EXISTS(SELECT 1 FROM indigo_mfa_device d WHERE d.user_id=u.id AND d.digest=${hash} AND d.expires_at>clock_timestamp()) AS remembered
 FROM "user" u JOIN session s ON s.user_id=u.id AND s.id=${c.sessionId}
 LEFT JOIN indigo_mfa_factor f ON f.user_id=u.id
 LEFT JOIN indigo_mfa_grant g ON g.user_id=u.id AND g.session_id=s.id
 LEFT JOIN indigo_mfa_import i ON i.user_id=u.id
 WHERE u.id=${c.userId} AND NOT u.banned AND s.expires_at>(clock_timestamp() AT TIME ZONE 'UTC')
 AND ${userWritableCondition(c.userId)} ${lock ? sql`FOR SHARE OF s` : sql``}`);
  if (!row || !ROLES.some((role) => role === row.role)) return null;
  const staff = Policy.for(row.role).canAccessAdmin();
  if (
    row.disposition === 'hold' ||
    (row.imported && !row.disposition) ||
    (row.guest && (staff || row.enrolled))
  )
    return null;
  const age = row.age !== null && row.age >= 0 ? row.age : Infinity;
  const verified =
    row.purpose === 'verified' && row.enrolled && !row.recovering;
  const allowed =
    !row.recovering &&
    (row.enrolled
      ? row.remembered || (verified && age < (staff ? 86400 : 43200))
      : !staff);
  const fresh = verified && age < (staff ? 86400 : 300);
  const canSetup =
    age < 300 &&
    (row.recovering
      ? row.purpose === 'replace'
      : !row.enrolled && row.purpose === 'primary');
  // Even staff need a proof from the last five minutes to transfer a factor.
  return {
    ...row,
    allowed,
    staff,
    fresh,
    canSetup,
    canTransfer: verified && age < 300,
  };
}
/** A new brand session has no primary setup grant or transferable device proof. */
export async function handoffAccess(db: DbClient, session: Primary) {
  const state = await snapshot(db, {
    ...session,
    key: '',
    issuer: '',
    origin: '',
  });
  if (!state || state.recovering) return 'deny';
  if (state.allowed) return 'allow';
  return state.enrolled ? 'challenge' : 'deny';
}
export async function access(db: DbClient, c: Browser, sensitive = false) {
  const state = await snapshot(db, c);
  if (!state?.allowed || (sensitive && state.enrolled && !state.fresh))
    return null;
  return { role: state.role, email: state.email, guest: state.guest };
}
export async function allowAutomation(db: DbClient, userId: string) {
  const [owner] = await db.execute<{
    role: string;
  }>(sql`SELECT u.role FROM "user" u
 LEFT JOIN indigo_mfa_factor f ON f.user_id=u.id
 LEFT JOIN indigo_mfa_import i ON i.user_id=u.id
 WHERE u.id=${userId} AND NOT u.banned AND u.is_anonymous IS NOT TRUE AND f.secret IS NULL
 AND ((u.identity_origin IS DISTINCT FROM 'imported' AND (u.identity_origin IS NOT NULL OR substring(u.id,15,1)<>'5')) OR i.disposition IN ('clear','reverified'))
 AND i.disposition IS DISTINCT FROM 'hold' AND ${userWritableCondition(userId)}`);
  return Boolean(
    owner &&
    ROLES.some((role) => role === owner.role) &&
    !Policy.for(owner.role).canAccessAdmin()
  );
}
async function issue(
  tx: DrizzleDBOrTx,
  c: Primary,
  purpose: 'primary' | 'verified' | 'replace'
) {
  // A new proof must never renew a previous setup window.
  await tx.execute(
    sql`DELETE FROM indigo_mfa_pending WHERE user_id=${c.userId} AND session_id=${c.sessionId} AND purpose='setup'`
  );
  await tx.execute(sql`INSERT INTO indigo_mfa_grant(user_id,session_id,purpose)
 VALUES(${c.userId},${c.sessionId},${purpose})
 ON CONFLICT(session_id) DO UPDATE SET issued_at=clock_timestamp(),purpose=excluded.purpose
 WHERE indigo_mfa_grant.user_id=excluded.user_id`);
}
// Only call for the new session returned by actual password or provider sign-in.
export async function signedIn(db: DrizzleDB, c: Browser) {
  return withUserWrite(db, c.userId, async (tx) => {
    const state = await snapshot(tx, c, true);
    if (state && !state.guest && !state.enrolled) await issue(tx, c, 'primary');
  });
}
async function rotate(tx: DrizzleDBOrTx, c: Browser) {
  await tx.execute(
    sql`DELETE FROM indigo_mfa_recovery WHERE user_id=${c.userId}`
  );
  const codes = generateRecovery();
  const values = codes.map(
    (code) => sql`(${c.userId},${digest(c.key, c.userId, 'recovery', code)})`
  );
  await tx.execute(
    sql`INSERT INTO indigo_mfa_recovery(user_id,digest) VALUES ${sql.join(values, sql`,`)}`
  );
  return codes;
}
async function revoke(tx: DrizzleDBOrTx, c: Primary) {
  await tx.execute(sql`SELECT public.indigo_mfa_revoke(${c.userId})`);
}
// Once a factor is removed, an old unverified primary session would become
// valid again. Retire the other sessions in the same transaction as the change.
async function retireOtherSessions(tx: DrizzleDBOrTx, c: Primary) {
  await tx.execute(
    sql`DELETE FROM session WHERE user_id=${c.userId} AND id<>${c.sessionId}`
  );
}
async function record(
  tx: DrizzleDBOrTx,
  c: Primary,
  action: Command['action'] | 'remember'
) {
  await tx.execute(
    sql`DELETE FROM indigo_mfa_event WHERE user_id=${c.userId} AND occurred_at<clock_timestamp()-interval '180 days'`
  );
  await tx.execute(
    sql`INSERT INTO indigo_mfa_event(user_id,action) VALUES(${c.userId},${action})`
  );
}
async function success(
  tx: DrizzleDBOrTx,
  c: Browser,
  action: Command['action'],
  remember = false
) {
  await issue(tx, c, 'verified');
  await record(tx, c, action);
  if (!remember) return { ok: true as const };
  const device = randomBytes(32).toString('base64url');
  await tx.execute(sql`DELETE FROM indigo_mfa_device WHERE user_id=${c.userId} AND
 (expires_at<=clock_timestamp() OR digest=${digest(c.key, c.userId, 'device', c.device ?? '')})`);
  await tx.execute(sql`DELETE FROM indigo_mfa_device WHERE user_id=${c.userId} AND digest IN
 (SELECT digest FROM indigo_mfa_device WHERE user_id=${c.userId} ORDER BY expires_at DESC,digest OFFSET 9)`);
  await tx.execute(sql`INSERT INTO indigo_mfa_device(user_id,digest,expires_at)
 VALUES(${c.userId},${digest(c.key, c.userId, 'device', device)},clock_timestamp()+interval '30 days')`);
  await record(tx, c, 'remember');
  return { ok: true as const, device };
}
const denied = { ok: false, error: 'denied' } as const;
const invalid = { ok: false, error: 'invalid' } as const;
export async function perform(db: DrizzleDB, c: Browser, input: unknown) {
  const parsed = request.safeParse(input);
  if (!parsed.success) return invalid;
  const cmd = parsed.data;
  // Only initial discovery can omit the displayed session. The signed cookie is authoritative.
  if (
    (cmd.action !== 'status' || cmd.browserId !== undefined) &&
    cmd.browserId !== c.sessionId
  )
    return { ok: false, error: 'signin' } as const;
  return withUserWrite(db, c.userId, async (tx) => {
    const state = await snapshot(tx, c, true);
    if (!state || state.guest) return denied;
    const { allowed, staff, enrolled, fresh, canSetup, recovering } = state;
    const ctx = { ...c, email: state.email };
    const owner = c.userId;
    if (cmd.action === 'status') {
      const keys =
        enrolled && !recovering
          ? (await listKeys(tx, ctx)).filter(
              (k) => k.rp === new URL(c.origin).hostname
            )
          : [];
      return {
        ok: true as const,
        status: {
          browserId: c.sessionId,
          allowed,
          staff,
          enrolled,
          fresh,
          canSetup,
          canTransfer: state.canTransfer,
          recovering,
          hasKey: keys.length > 0,
          keys: fresh ? keys.map(({ id, label }) => ({ id, label })) : [],
        },
      };
    }
    if (cmd.action === 'cancelSetup') {
      // Identify the exact encrypted setup so a stale tab cannot discard a newer one.
      await tx.execute(sql`DELETE FROM indigo_mfa_pending
 WHERE user_id=${owner} AND session_id=${c.sessionId} AND origin=${c.origin} AND purpose='setup'
 AND sha256(convert_to(value,'UTF8'))=decode(${cmd.id},'hex')`);
      return { ok: true as const };
    }
    if (cmd.action === 'setup') {
      if (!canSetup && !state.canTransfer) return denied;
      const { ciphertext, uri, manualKey } = await enrollment(
        c.key,
        owner,
        c.issuer,
        state.email
      );
      const [pending] = await tx.execute<{
        setupId: string;
      }>(sql`INSERT INTO indigo_mfa_pending(user_id,purpose,session_id,origin,value,expires_at)
 VALUES(${owner},'setup',${c.sessionId},${c.origin},${ciphertext},(SELECT issued_at+interval '5 minutes' FROM indigo_mfa_grant WHERE session_id=${c.sessionId} AND user_id=${owner}))
 ON CONFLICT(user_id,purpose) DO UPDATE SET session_id=excluded.session_id,origin=excluded.origin,value=excluded.value,expires_at=excluded.expires_at
 RETURNING encode(sha256(convert_to(value,'UTF8')),'hex') AS "setupId"`);
      return { ok: true as const, uri, manualKey, setupId: pending.setupId };
    }
    if (cmd.action === 'register' || cmd.action === 'authenticate') {
      if (!enrolled || recovering || (cmd.action === 'register' && !fresh))
        return denied;
      const options = await challenge(tx, ctx, cmd.action);
      return options ? { ok: true as const, options } : denied;
    }
    if (
      cmd.action === 'rotate' ||
      cmd.action === 'disable' ||
      cmd.action === 'forget' ||
      cmd.action === 'removeKey'
    ) {
      if (!fresh || (staff && cmd.action === 'disable')) return denied;
      if (cmd.action === 'removeKey') {
        const [removed] = await tx.execute(
          sql`DELETE FROM indigo_mfa_passkey WHERE id=${cmd.id} AND user_id=${owner} AND rp=${new URL(c.origin).hostname} RETURNING id`
        );
        if (!removed) return denied;
      }
      await revoke(tx, c);
      await record(tx, c, cmd.action);
      if (cmd.action === 'disable') {
        await retireOtherSessions(tx, c);
        await tx.execute(
          sql`DELETE FROM indigo_mfa_factor WHERE user_id=${owner}`
        );
        return { ok: true as const, clear: true };
      }
      return {
        ok: true as const,
        clear: true,
        codes: cmd.action === 'rotate' ? await rotate(tx, c) : undefined,
      };
    }
    if (
      cmd.action === 'enroll'
        ? !canSetup && !state.canTransfer
        : !enrolled || (recovering && cmd.action !== 'recover')
    )
      return denied;
    if (cmd.action === 'addKey' && !fresh) return denied;
    // Failed attempts are ordinary return values. Throwing here would roll the counter back.
    await tx.execute(
      sql`INSERT INTO indigo_mfa_factor(user_id) VALUES(${owner}) ON CONFLICT DO NOTHING`
    );
    const [factor] = await tx.execute<{
      secret: string | null;
      last_step: string | null;
      seconds: number;
    }>(sql`
 UPDATE indigo_mfa_factor SET
 attempts=CASE WHEN window_start<=clock_timestamp()-interval '15 minutes' THEN 1 ELSE attempts+1 END,
 window_start=CASE WHEN window_start<=clock_timestamp()-interval '15 minutes' THEN clock_timestamp() ELSE window_start END
 WHERE user_id=${owner} AND (attempts<10 OR window_start<=clock_timestamp()-interval '15 minutes')
 RETURNING secret,last_step,extract(epoch from clock_timestamp())::float8 AS seconds`);
    if (!factor) return { ok: false as const, error: 'limited' as const };
    switch (cmd.action) {
      case 'enroll': {
        const [pending] = await tx.execute<{
          value: string;
        }>(sql`SELECT value FROM indigo_mfa_pending
 WHERE user_id=${owner} AND session_id=${c.sessionId} AND origin=${c.origin} AND purpose='setup' AND expires_at>clock_timestamp()`);
        if (!pending) return invalid;
        const step = await matchStep(
          c.key,
          owner,
          pending.value,
          cmd.code,
          factor.seconds,
          -1
        );
        if (step === null) return invalid;
        await revoke(tx, c);
        await retireOtherSessions(tx, c);
        await tx.execute(
          sql`UPDATE indigo_mfa_factor SET secret=${pending.value},last_step=${step},recovering=false WHERE user_id=${owner}`
        );
        await tx.execute(
          sql`DELETE FROM indigo_mfa_passkey WHERE user_id=${owner}`
        );
        return {
          ...(await success(tx, c, cmd.action)),
          codes: await rotate(tx, c),
          clear: true,
        };
      }
      case 'verify': {
        if (!factor.secret) return denied;
        const step = await matchStep(
          c.key,
          owner,
          factor.secret,
          cmd.code,
          factor.seconds,
          Number(factor.last_step)
        );
        if (step === null) return invalid;
        await tx.execute(
          sql`UPDATE indigo_mfa_factor SET last_step=${step} WHERE user_id=${owner}`
        );
        return success(tx, c, cmd.action, cmd.remember);
      }
      case 'recover': {
        const [used] = await tx.execute(
          sql`DELETE FROM indigo_mfa_recovery WHERE user_id=${owner} AND digest=${digest(c.key, owner, 'recovery', cmd.code)} RETURNING user_id`
        );
        if (!used) return invalid;
        await revoke(tx, c);
        await retireOtherSessions(tx, c);
        await tx.execute(
          sql`DELETE FROM indigo_mfa_passkey WHERE user_id=${owner}`
        );
        await tx.execute(
          sql`UPDATE indigo_mfa_factor SET recovering=true WHERE user_id=${owner}`
        );
        await issue(tx, c, 'replace');
        await record(tx, c, cmd.action);
        return { ok: true as const, clear: true };
      }
      case 'addKey': {
        if (!(await addKey(tx, ctx, cmd.response, cmd.label))) return invalid;
        await record(tx, c, cmd.action);
        return { ok: true as const };
      }
      case 'confirmKey':
        if (!(await confirmKey(tx, ctx, cmd.response))) return invalid;
        return success(tx, c, cmd.action, cmd.remember);
    }
  });
}
