import {
  type AffiliateReviewContext,
  authorizeAffiliateReview,
} from './commission-review';
import {
  type InviteReader,
  type InviteReviewHold,
  readInviteEvidence,
} from './invite-rewards';
import { memberInviteRules } from './member-invites';
import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const inviteReviewInput = z
  .object({ page: z.number().int().min(1).max(100000) })
  .strict();
type Result =
  InviteReviewHold | 'waiting' | 'recorded' | 'pending' | 'reversed' | 'refund';
export async function reviewInvites(
  ctx: AffiliateReviewContext,
  input: z.infer<typeof inviteReviewInput>,
  adapter: InviteReader | undefined
) {
  const { page } = inviteReviewInput.parse(input);
  const staff = ctx.session.user.id;
  return ctx.db.transaction(
    async (tx) => {
      await authorizeAffiliateReview(tx, ctx);
      const rules = memberInviteRules();
      if (!rules || !adapter) return null;
      const claims = await tx.execute<{
        friend_id: string;
        registration_id: string;
        day: string;
      }>(sql`
     SELECT friend_id,registration_id,to_char(claimed_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day
     FROM public.saas_invite_claims
     WHERE friend_id<>${staff} AND inviter_id<>${staff}
     ORDER BY claimed_at DESC,registration_id DESC LIMIT 11 OFFSET ${(page - 1) * 10}`);
      const rows: { reference: string; day: string; state: Result }[] = [];
      for (const claim of claims.slice(0, 10)) {
        let hold: InviteReviewHold = 'attribution';
        let state: Result;
        try {
          const result = await readInviteEvidence(
            tx,
            claim.friend_id,
            adapter,
            rules.minimumCents,
            (stage) => {
              hold = stage;
            }
          );
          switch (result.state) {
            case 'missing':
              state = 'attribution';
              break;
            case 'pending':
              state = result.paid.refunded ? 'refund' : 'pending';
              break;
            case 'duplicate':
              state = 'recorded';
              break;
            default:
              state = result.state;
          }
        } catch (error) {
          if (!(
            error instanceof TRPCError &&
            ['FORBIDDEN', 'PRECONDITION_FAILED'].includes(error.code)
          ))
            throw error;
          state = hold;
        }
        const reference = createHash('sha256')
          .update('invite-review:' + claim.registration_id)
          .digest('hex')
          .slice(0, 16);
        rows.push({ reference, day: claim.day, state });
      }
      if (memberInviteRules() !== rules)
        throw new TRPCError({ code: 'FORBIDDEN' });
      await authorizeAffiliateReview(tx, ctx);
      return { rows, more: claims.length > 10 };
    },
    { isolationLevel: 'repeatable read' }
  );
}
