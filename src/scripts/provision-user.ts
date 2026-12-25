import { and, eq, like, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { z } from 'zod';

import { lockUserWriteFence } from '@/core/lib/analytics/user-write-fence';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import type { DrizzleDB } from '@/server/db';
import {
  type NewUser,
  account,
  oauthAccessToken,
  session,
  user,
  verification,
} from '@/server/db/schema/auth';

type ProvisionedUser = Pick<
  NewUser,
  'id' | 'name' | 'email' | 'emailVerified' | 'image' | 'role' | 'createdAt'
>;

/** Trusted installer/seed only. Hash the verified credential before opening the transaction. */
export async function provisionCredentialUser<
  TSchema extends Record<string, unknown>,
>(
  database: PostgresJsDatabase<TSchema>,
  fields: ProvisionedUser,
  passwordHash: string
): Promise<void> {
  await database.transaction(async (tx) => {
    await tx.insert(user).values({
      ...fields,
      ...nativeUserLifecycleFields(),
      registeredAt: sql`date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')`,
    });
    await tx.insert(account).values({
      id: crypto.randomUUID(),
      accountId: fields.id,
      providerId: 'credential',
      userId: fields.id,
      password: passwordHash,
    });
  });
}

export function installerCredentials(input: {
  email: string;
  name: string | undefined;
  password: string | undefined;
  localAuto: boolean;
  publicEmail: string | undefined;
  publicPassword: string | undefined;
}) {
  const email = input.email.trim().toLowerCase();
  if (email.length > 254 || !z.email().safeParse(email).success)
    throw new Error('Invalid installer email.');
  const generated = input.password === undefined && input.localAuto;
  const password = generated
    ? randomBytes(24).toString('base64url')
    : input.password;
  if (!password || password.trim().length < 12 || password.length > 128)
    throw new Error(
      'Invalid installer password. Set INIT_ADMIN_PASSWORD to 12 to 128 characters.'
    );
  if (
    input.publicEmail?.trim().toLowerCase() === email ||
    input.publicPassword === password
  )
    throw new Error(
      'Installer credentials must be separate from the public demo.'
    );
  return {
    email,
    name: input.name?.trim() || email.split('@')[0] || email,
    password,
    generated,
  };
}

export function canGenerateLocalPassword(
  databaseUrl: string,
  env: NodeJS.ProcessEnv,
  auto: boolean
) {
  const loopback = ['localhost', '127.0.0.1', '[::1]'];
  for (const origin of [env.NEXT_PUBLIC_APP_URL, env.BETTER_AUTH_URL]) {
    if (!origin) continue;
    if (!URL.canParse(origin) || !loopback.includes(new URL(origin).hostname))
      return false;
  }
  const url = new URL(databaseUrl);
  return (
    auto &&
    env.NODE_ENV !== 'production' &&
    !env.CI &&
    env.INDIGO_ROBOTS_PROFILE !== 'demo' &&
    loopback.includes(url.hostname) &&
    !url.searchParams.has('host') &&
    !url.searchParams.has('hostaddr')
  );
}

export async function readPrivatePassword(label: 'Admin' | 'New') {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('An interactive terminal is required.');
  const read = async (label: string) => {
    process.stdout.write(label);
    // Keep terminal editing but discard the readline echo.
    const muted = new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    });
    const rl = createInterface({
      input: process.stdin,
      output: muted,
      terminal: true,
    });
    try {
      return await new Promise<string>((resolve, reject) => {
        const cancel = () =>
          reject(new Error('Account password entry cancelled.'));
        rl.once('SIGINT', cancel);
        rl.once('close', cancel);
        rl.question('', resolve);
      });
    } finally {
      rl.close();
      muted.end();
      process.stdout.write('\n');
    }
  };
  const password = await read(`  ${label} password (12 to 128 characters): `);
  if (password !== (await read('  Confirm password: ')))
    throw new Error('Account passwords do not match.');
  if (password.trim().length < 12 || password.length > 128)
    throw new Error('A password of 12 to 128 characters is required.');
  return password;
}

export function requireReviewSchema(
  state: { installed: boolean; protected: boolean } | undefined,
  expected: boolean
) {
  if (
    !state ||
    (expected && !state.installed) ||
    (state.installed && !state.protected)
  )
    throw new Error('Review state unavailable. Check the security migrations.');
}

/** Trusted local maintenance only. Never override import decisions or erasure holds. */
export async function changeLocalAccount(
  db: DrizzleDB,
  expected: { id: string; email: string },
  change: { kind: 'password'; hash: string } | { kind: 'promote' }
) {
  const { MODULE_DATABASE_DEFINITIONS } =
    await import('@/generated/module-database');
  return db.transaction(async (tx) => {
    const id = expected.id;
    await lockUserWriteFence(tx, id);
    const [owner] = await tx
      .select({
        email: user.email,
        role: user.role,
        emailVerified: user.emailVerified,
        banned: user.banned,
        origin: user.identityOrigin,
        anonymous: user.isAnonymous,
      })
      .from(user)
      .where(eq(user.id, id))
      .limit(1)
      .for('update');
    if (
      !owner ||
      owner.email !== expected.email ||
      !owner.emailVerified ||
      owner.banned ||
      owner.origin !== 'native' ||
      owner.anonymous !== false
    )
      throw new Error('Account is unavailable for local maintenance.');
    // A standalone CLI has no module hooks. Honor retained review rows even
    // when the optional module has been removed from the current build.
    const [security] = await tx.execute<{
      installed: boolean;
      protected: boolean;
    }>(
      sql`SELECT to_regclass('public.indigo_mfa_import') IS NOT NULL AS installed,
       (SELECT count(*)=3 FROM pg_catalog.pg_trigger
        WHERE tgenabled IN ('O','A') AND (tgrelid,tgname) IN (
          (to_regclass('public.account'),'indigo_mfa_account_changed'),
          (to_regclass('public."user"'),'indigo_mfa_identity_changed'),
          (to_regclass('public.indigo_mfa_import'),'indigo_mfa_review_changed')
        )) AS protected`
    );
    requireReviewSchema(
      security,
      MODULE_DATABASE_DEFINITIONS.some(
        ({ id }: { id: string }) => id === 'core-mfa'
      )
    );
    if (security?.installed) {
      const [review] = await tx.execute<{ disposition: string }>(
        sql`SELECT disposition FROM public.indigo_mfa_import WHERE user_id=${id} FOR SHARE`
      );
      if (review && !['clear', 'reverified'].includes(review.disposition))
        throw new Error('Account requires independent review.');
    }
    const rows = await tx
      .select({ id: account.id, owner: account.accountId })
      .from(account)
      .where(and(eq(account.userId, id), eq(account.providerId, 'credential')))
      .limit(2)
      .for('update');
    const current = rows[0];
    if (rows.length > 1 || (current && current.owner !== id))
      throw new Error('Ambiguous credential ownership.');
    if (change.kind === 'promote') {
      if (owner.role === 'superadmin') return false;
      await tx
        .update(user)
        .set({ role: 'superadmin', updatedAt: new Date() })
        .where(eq(user.id, id));
    } else {
      if (!change.hash) throw new Error('Missing credential.');
      if (current)
        await tx
          .update(account)
          .set({ password: change.hash, updatedAt: new Date() })
          .where(eq(account.id, current.id));
      else
        await tx.insert(account).values({
          id: crypto.randomUUID(),
          accountId: id,
          userId: id,
          providerId: 'credential',
          password: change.hash,
        });
    }
    // MFA installations also retire remembered devices and pending grants via
    // triggers. The base install must revoke sessions and reset links itself.
    await tx.delete(session).where(eq(session.userId, id));
    await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, id));
    await tx
      .delete(verification)
      .where(
        and(
          eq(verification.value, id),
          like(verification.identifier, 'reset-password:%')
        )
      );
    return true;
  });
}
