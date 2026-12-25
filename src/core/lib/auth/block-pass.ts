import type { GenericEndpointContext } from '@better-auth/core';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError } from 'better-auth/api';
import { and, eq, gt, isNull, or } from 'drizzle-orm';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';

const SECONDS = 30 * 60;
const pass = z.string().regex(/^([0-9a-f-]{36})\.(\d{10})\.([0-9a-f]{64})$/);

function sign(purpose: string, secret: string, owner: string, expires: string) {
  return createHmac('sha256', secret)
    .update(JSON.stringify([purpose, owner, expires]))
    .digest('hex');
}

function createPass(
  purpose: string,
  secret: string,
  owner: string,
  now: number
) {
  const expires = String(Math.floor(now / 1000) + SECONDS);
  return [owner, expires, sign(purpose, secret, owner, expires)].join('.');
}

function openPass(
  purpose: string,
  secret: string,
  value: unknown,
  now: number
) {
  const parsed = pass.safeParse(value);
  if (!parsed.success || !secret) return null;
  const [owner = '', expires = '', proof = ''] = parsed.data.split('.');
  const expected = sign(purpose, secret, owner, expires);
  return timingSafeEqual(Buffer.from(proof), Buffer.from(expected)) &&
    Number(expires) * 1000 > now
    ? owner
    : null;
}

/** The present block of an account, or null. */
export async function activeBlock(userId: string) {
  const [row] = await db
    .select({
      reason: user.banReason,
      until: user.banExpires,
      name: user.name,
      email: user.email,
      lang: user.lang,
    })
    .from(user)
    .where(
      and(
        eq(user.id, userId),
        eq(user.banned, true),
        or(isNull(user.banExpires), gt(user.banExpires, new Date()))
      )
    )
    .limit(1);
  return row ?? null;
}

/** Runs before the admin plugin, which refuses the session of a blocked account too. */
async function issuePass(
  names: { cookie: string; purpose: string },
  ctx: GenericEndpointContext | null,
  userId: string
) {
  if (!ctx || !(await activeBlock(userId))) return;
  const cookie = ctx.setCookie(
    names.cookie,
    createPass(names.purpose, ctx.context.secret, userId, Date.now()),
    {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: SECONDS,
    }
  );
  // A redirect keeps the cookies of the request, a plain refusal drops them. So the
  // password login is refused here, with the same code as the admin plugin.
  if (!ctx.path.startsWith('/callback'))
    throw new APIError(
      'FORBIDDEN',
      { message: 'This account is restricted.', code: 'BANNED_USER' },
      { 'set-cookie': cookie }
    );
}

/**
 * A blocked account gets no session. Whoever proved the ownership at the login gets a short
 * pass instead: a page of the project may show the reason and accept a message to support with
 * it, nothing else. The prefix names the cookie and the signature.
 *
 * Install the plugin in `plugins` of src/config/auth-options.ts. Those run before the admin
 * plugin, which refuses the session right after.
 */
export function blockedAccountPass(prefix: string) {
  const names = {
    cookie: prefix + '-blocked',
    purpose: prefix + '-blocked-v1',
  };
  return {
    cookie: names.cookie,
    create: (secret: string, owner: string, now: number) =>
      createPass(names.purpose, secret, owner, now),
    /** The owner of a valid pass. Read `activeBlock` too, the block may be over. */
    open: (secret: string, value: unknown, now: number) =>
      openPass(names.purpose, secret, value, now),
    plugin: () =>
      ({
        id: 'blocked-account-pass',
        init: () => ({
          options: {
            databaseHooks: {
              session: {
                create: {
                  before: async (created, ctx) =>
                    issuePass(names, ctx, created.userId),
                },
              },
            },
          },
        }),
      }) satisfies BetterAuthPlugin,
  };
}
