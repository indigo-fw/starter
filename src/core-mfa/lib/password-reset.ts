import { runWithTransaction } from '@better-auth/core/context';
import {
  APIError,
  createAuthEndpoint,
  requestPasswordReset,
  resetPassword,
} from 'better-auth/api';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

import { lockUserWriteFence } from '@/core/lib/analytics/user-write-fence';
import { requireAuthTransaction } from '@/core/lib/auth/transaction-effects';

function invalid(): never {
  throw new APIError('BAD_REQUEST', {
    code: 'INVALID_TOKEN',
    message: 'Invalid token',
  });
}

async function checkOwner(id: string, email?: string) {
  const tx = requireAuthTransaction();
  await lockUserWriteFence(tx, id);
  const [account] = await tx.execute<{
    imported: boolean;
    email: string;
  }>(sql`SELECT email,
       (coalesce(identity_origin='imported',false) OR (identity_origin IS NULL AND substring(id,15,1)='5')) AS imported
       FROM "user" WHERE id=${id} AND NOT banned AND NOT coalesce(is_anonymous,false) FOR UPDATE`);
  if (!account || (email !== undefined && account.email !== email)) invalid();
  const [review] = await tx.execute<{ disposition: string }>(
    sql`SELECT disposition FROM indigo_mfa_import WHERE user_id=${id} FOR SHARE`
  );
  if (review?.disposition === 'hold' || (account.imported && !review))
    invalid();
}

// A concurrent change of address must not issue a new usable link to the
// previous mailbox after the database has retired its outstanding proofs.
export const requestRecovery = createAuthEndpoint(
  '/request-password-reset',
  requestPasswordReset.options,
  async (ctx) => {
    const acknowledged = {
      status: true,
      message:
        'If this email exists in our system, check your email for the reset link',
    };
    try {
      return await runWithTransaction(ctx.context.adapter, async () => {
        const email = ctx.body.email.toLowerCase();
        const [owner] = await requireAuthTransaction().execute<{ id: string }>(
          sql`SELECT id FROM "user" WHERE email=${email} LIMIT 1`
        );
        if (!owner) return ctx.json(acknowledged);
        await checkOwner(owner.id, email);
        const result = await requestPasswordReset({
          ...ctx,
          asResponse: false,
          returnHeaders: false,
          returnStatus: false,
        });
        return ctx.json(result);
      });
    } catch {
      // A blocked owner, unavailable queue or unknown address has one public response.
      return ctx.json(acknowledged);
    }
  }
);

// Serialize all pending links for this owner. Let Better Auth keep its own
// password validation, credential hashing, account hooks and session cleanup.
export const atomicPasswordReset = createAuthEndpoint(
  '/reset-password',
  resetPassword.options,
  async (ctx) => {
    const token = ctx.body.token || ctx.query?.token;
    if (!token || token.length > 256) invalid();
    const identifier = 'reset-password:' + token;
    try {
      return await runWithTransaction(ctx.context.adapter, async () => {
        const tx = requireAuthTransaction();
        const candidates = await tx.execute<{ value: string }>(
          sql`SELECT value FROM verification WHERE identifier=${identifier} LIMIT 2`
        );
        const owner = z.string().uuid().safeParse(candidates[0]?.value);
        if (!owner.success || candidates.length !== 1) invalid();
        const id = owner.data;
        await checkOwner(id);
        // Re-read after the owner lock. A concurrent reset can retire this link.
        const proof = await tx.execute<{
          value: string;
        }>(sql`SELECT value FROM verification
        WHERE identifier=${identifier} AND expires_at>(clock_timestamp() AT TIME ZONE 'UTC') LIMIT 2 FOR UPDATE`);
        if (proof.length !== 1 || proof[0]?.value !== id) invalid();
        const result = await resetPassword({
          ...ctx,
          asResponse: false,
          returnHeaders: false,
          returnStatus: false,
        });
        if (!result.status) invalid();
        await tx.execute(
          sql`DELETE FROM verification WHERE value=${id} AND identifier LIKE 'reset-password:%'`
        );
        return ctx.json({ status: true });
      });
    } catch (error) {
      if (error instanceof APIError) throw error;
      invalid();
    }
  }
);
