import { sql } from 'drizzle-orm';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';

import type { DrizzleDBOrTx } from '@/server/db';

export const guestProvider = z.enum(['google', 'discord']);
export type GuestProvider = z.infer<typeof guestProvider>;
export const guestStateSeconds = 300;
const randomValue = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
type Binding = {
  userId: string;
  sessionId: string;
  organizationId: string;
  origin: string;
  provider: GuestProvider;
  clientId: string;
};

function proof(
  secret: string,
  binding: Binding,
  state: string,
  browser: string
) {
  const values = JSON.stringify([
    binding.userId,
    binding.sessionId,
    binding.organizationId,
    binding.origin,
    binding.provider,
    binding.clientId,
    state,
    browser,
  ]);
  const digest = (purpose: string) =>
    createHmac('sha256', secret).update(
      'indigo-guest-v1:' + purpose + ':' + values
    );
  return {
    key: createHash('sha256').update(state).digest('hex'),
    binding: digest('binding').digest('hex'),
    codeVerifier: digest('pkce').digest('base64url'),
    nonce: digest('nonce').digest('base64url'),
  };
}

export async function beginGuestSocial(
  tx: DrizzleDBOrTx,
  secret: string,
  binding: Binding
) {
  const state = randomBytes(32).toString('base64url');
  const browser = randomBytes(32).toString('base64url');
  const p = proof(secret, binding, state, browser);
  await tx.execute(sql`DELETE FROM indigo_guest_oauth_states WHERE state_digest IN
    (SELECT state_digest FROM indigo_guest_oauth_states WHERE expires_at<=clock_timestamp()
     ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED)`);
  await tx.execute(sql`INSERT INTO indigo_guest_oauth_states(state_digest,binding_digest,expires_at)
    VALUES (${p.key},${p.binding},clock_timestamp()+${guestStateSeconds} * interval '1 second')`);
  return {
    state,
    browser,
    nonce: p.nonce,
    codeChallenge: createHash('sha256')
      .update(p.codeVerifier)
      .digest('base64url'),
  };
}

export async function claimGuestSocial(
  tx: DrizzleDBOrTx,
  secret: string,
  binding: Binding,
  state: string,
  browser: string
) {
  if (
    !randomValue.safeParse(state).success ||
    !randomValue.safeParse(browser).success
  )
    return null;
  const p = proof(secret, binding, state, browser);
  const rows =
    await tx.execute(sql`DELETE FROM indigo_guest_oauth_states WHERE state_digest=${p.key}
     AND binding_digest=${p.binding} AND expires_at>clock_timestamp() RETURNING 1`);
  return rows.length === 1
    ? { codeVerifier: p.codeVerifier, nonce: p.nonce }
    : null;
}
