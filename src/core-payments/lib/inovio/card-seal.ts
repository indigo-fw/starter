import { TRPCError } from '@trpc/server';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'node:crypto';
import { z } from 'zod';

/** The processor's references for a card. Never a card number. */
export const cardReference = z
  .object({
    customerId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    cardId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  })
  .strict();
export type CardReference = z.infer<typeof cardReference>;

const KEY = /^[0-9a-fA-F]{64}$/;
export const cardSealReady = () => KEY.test(process.env.ENCRYPTION_KEY ?? '');

function key(purpose: string) {
  const root = process.env.ENCRYPTION_KEY ?? '';
  if (!KEY.test(root))
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'ENCRYPTION_KEY must be 64 hexadecimal characters',
    });
  return createHmac('sha256', Buffer.from(root, 'hex'))
    .update('stored-card:' + purpose)
    .digest();
}

export const customerLookup = (customerId: string) =>
  createHmac('sha256', key('lookup')).update(customerId).digest('hex');

/** Bound to its membership, so a sealed value copied to another row cannot be opened there. */
export function sealCard(membership: string, card: CardReference): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key('seal'), iv);
  cipher.setAAD(Buffer.from(membership));
  const body = Buffer.concat([
    cipher.update(JSON.stringify(cardReference.parse(card)), 'utf8'),
    cipher.final(),
  ]);
  return (
    'v1.' + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')
  );
}

export function openCard(membership: string, sealed: string): CardReference {
  const secret = key('seal');
  try {
    const raw = Buffer.from(sealed.replace(/^v1\./, ''), 'base64url');
    const cipher = createDecipheriv('aes-256-gcm', secret, raw.subarray(0, 12));
    cipher.setAAD(Buffer.from(membership));
    cipher.setAuthTag(raw.subarray(12, 28));
    const body = Buffer.concat([
      cipher.update(raw.subarray(28)),
      cipher.final(),
    ]);
    return cardReference.parse(JSON.parse(body.toString('utf8')));
  } catch {
    // A wrong key must never look like a member without a card.
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'A stored card cannot be opened with this ENCRYPTION_KEY',
    });
  }
}
