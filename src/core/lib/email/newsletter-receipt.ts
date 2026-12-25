import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * An explicit newsletter opt-in, kept in the preference `newsletterConsent` and null after a
 * withdrawal. The target binds it to one account and address, so a new address asks again.
 */
export const newsletterReceipt = z
  .object({
    version: z.literal(1),
    revision: z.string().uuid(),
    target: z.string().length(64),
    at: z.number().int().positive(),
  })
  .strict();

/** The account and address a receipt was given for. Stored, so the format stays. */
export function newsletterTarget(
  userId: string,
  registrationId: string | null,
  email: string
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'newsletter-v1',
        userId,
        registrationId ?? '',
        email.trim().toLowerCase(),
      ])
    )
    .digest('hex');
}
