import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

import type { DrizzleDBOrTx } from '@/server/db';

const binary = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(8192);
export const keyId = binary.max(1400);
const common = z.object({
  id: keyId,
  rawId: keyId,
  type: z.literal('public-key'),
  clientExtensionResults: z.object({}).default({}),
});
export const registration = common.extend({
  response: z.object({
    clientDataJSON: binary,
    attestationObject: binary.max(32768),
  }),
});
export const assertion = common.extend({
  response: z.object({
    clientDataJSON: binary,
    authenticatorData: binary,
    signature: binary,
    userHandle: binary.nullish(),
  }),
});
export type Context = {
  userId: string;
  sessionId: string;
  origin: string;
  issuer: string;
  email: string;
};
export async function listKeys(tx: DrizzleDBOrTx, c: Context) {
  return Array.from(
    await tx.execute<{ id: string; label: string; rp: string }>(
      sql`SELECT id,label,rp FROM indigo_mfa_passkey WHERE user_id=${c.userId} ORDER BY created_at,id LIMIT 11`
    )
  );
}
async function takeChallenge(
  tx: DrizzleDBOrTx,
  c: Context,
  purpose: 'authenticate' | 'register'
) {
  const [row] = await tx.execute<{ value: string }>(
    sql`DELETE FROM indigo_mfa_pending WHERE user_id=${c.userId} AND session_id=${c.sessionId} AND purpose=${purpose} AND origin=${c.origin} AND expires_at>clock_timestamp() RETURNING value`
  );
  return row?.value;
}
export async function challenge(
  tx: DrizzleDBOrTx,
  c: Context,
  purpose: 'authenticate' | 'register'
) {
  const rpID = new URL(c.origin).hostname;
  const keys = await listKeys(tx, c);
  const credentials = keys
    .filter((k) => k.rp === rpID)
    .map(({ id }) => ({ id }));
  if (purpose === 'register' ? keys.length >= 10 : credentials.length === 0)
    return null;
  const options =
    purpose === 'register'
      ? await generateRegistrationOptions({
          rpName: c.issuer,
          rpID,
          userID: new TextEncoder().encode(c.userId),
          userName: c.email,
          excludeCredentials: credentials,
          authenticatorSelection: { userVerification: 'required' },
        })
      : await generateAuthenticationOptions({
          rpID,
          userVerification: 'required',
          allowCredentials: credentials,
        });
  await tx.execute(sql`INSERT INTO indigo_mfa_pending(user_id,purpose,session_id,origin,value,expires_at)
 VALUES(${c.userId},${purpose},${c.sessionId},${c.origin},${options.challenge},clock_timestamp()+interval '5 minutes')
 ON CONFLICT(user_id,purpose) DO UPDATE SET session_id=excluded.session_id,origin=excluded.origin,value=excluded.value,expires_at=excluded.expires_at`);
  return options;
}
function sameFrame(data: string) {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(data, 'base64url').toString('utf8')
    );
    return z
      .object({
        crossOrigin: z.literal(false).optional(),
        topOrigin: z.never().optional(),
      })
      .safeParse(value).success;
  } catch {
    return false;
  }
}
export async function addKey(
  tx: DrizzleDBOrTx,
  c: Context,
  response: z.infer<typeof registration>,
  label: string
) {
  const expectedChallenge = await takeChallenge(tx, c, 'register');
  if (
    !expectedChallenge ||
    response.rawId !== response.id ||
    !sameFrame(response.response.clientDataJSON) ||
    (await listKeys(tx, c)).length >= 10
  )
    return false;
  const rp = new URL(c.origin).hostname;
  const result = await verifyRegistrationResponse({
    response,
    expectedChallenge,
    expectedOrigin: c.origin,
    expectedRPID: rp,
    requireUserVerification: true,
  }).catch(() => null);
  if (!result?.verified || !result.registrationInfo.userVerified) return false;
  const { id, publicKey, counter } = result.registrationInfo.credential;
  if (id !== response.id) return false;
  const [row] =
    await tx.execute(sql`INSERT INTO indigo_mfa_passkey(id,user_id,rp,public_key,counter,label)
 VALUES(${id},${c.userId},${rp},${Buffer.from(publicKey).toString('base64url')},${counter},${label}) ON CONFLICT DO NOTHING RETURNING id`);
  return Boolean(row);
}
export async function confirmKey(
  tx: DrizzleDBOrTx,
  c: Context,
  input: z.infer<typeof assertion>
) {
  const expectedChallenge = await takeChallenge(tx, c, 'authenticate');
  const handle = input.response.userHandle;
  if (
    !expectedChallenge ||
    input.rawId !== input.id ||
    !sameFrame(input.response.clientDataJSON) ||
    (handle != null && handle !== Buffer.from(c.userId).toString('base64url'))
  )
    return false;
  const rp = new URL(c.origin).hostname;
  const [row] = await tx.execute<{ public_key: string; counter: string }>(
    sql`SELECT public_key,counter FROM indigo_mfa_passkey WHERE id=${input.id} AND user_id=${c.userId} AND rp=${rp} FOR UPDATE`
  );
  if (!row) return false;
  const result = await verifyAuthenticationResponse({
    expectedChallenge,
    expectedOrigin: c.origin,
    expectedRPID: rp,
    requireUserVerification: true,
    response: {
      ...input,
      response: { ...input.response, userHandle: handle ?? undefined },
    },
    credential: {
      id: input.id,
      publicKey: Buffer.from(row.public_key, 'base64url'),
      counter: Number(row.counter),
    },
  }).catch(() => null);
  if (!result?.verified || !result.authenticationInfo.userVerified)
    return false;
  await tx.execute(
    sql`UPDATE indigo_mfa_passkey SET counter=${result.authenticationInfo.newCounter} WHERE id=${input.id} AND user_id=${c.userId}`
  );
  return true;
}
