import type { WebhookEvent } from '../types/payment';
import { TRPCError } from '@trpc/server';
import type Stripe from 'stripe';
import { z } from 'zod';

export class VerifiedStripeMappingError extends TRPCError {
  constructor(error?: unknown) {
    super(
      error instanceof TRPCError
        ? { code: error.code, message: error.message }
        : {
            code: 'PRECONDITION_FAILED',
            message: 'Verified Stripe event needs reconciliation',
          }
    );
  }
}

export function stripePlatformMode(event: Stripe.Event) {
  const keyMode = /^(?:sk|rk)_(test|live)_./.exec(
    process.env.STRIPE_SECRET_KEY ?? ''
  )?.[1];
  if (
    event.context != null ||
    typeof event.livemode !== 'boolean' ||
    (event.account != null && !/^acct_[a-zA-Z0-9_]+$/.test(event.account))
  )
    throw new VerifiedStripeMappingError();
  const child = event.data.object;
  if ('livemode' in child && child.livemode !== event.livemode)
    throw new VerifiedStripeMappingError();
  return (
    event.account == null && keyMode === (event.livemode ? 'live' : 'test')
  );
}

const key = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_-]+$/);
const amount = z.number().int().positive().max(2147483647);
const fields = {
  environment: z.enum(['live', 'test']),
  accountScope: z
    .string()
    .min(1)
    .max(100)
    .regex(/^(platform|acct_[a-zA-Z0-9_]+)$/),
  eventId: key,
  occurred: z.number().int().positive().max(253402300799),
  charge: key,
  payment: key.nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  amount,
};
export const reviewNoticeSchema = z.union([
  z
    .strictObject({
      ...fields,
      kind: z.literal('charge.refunded'),
      original: amount,
    })
    .refine((row) => row.amount <= row.original),
  z.strictObject({
    ...fields,
    kind: z.enum([
      'charge.dispute.created',
      'charge.dispute.updated',
      'charge.dispute.closed',
      'charge.dispute.funds_withdrawn',
      'charge.dispute.funds_reinstated',
    ]),
    dispute: key,
    status: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z_]+$/),
  }),
]);
export type ReviewNotice = z.output<typeof reviewNoticeSchema>;
function id(value: string | { id: string } | null | undefined) {
  return typeof value === 'string' ? value : (value?.id ?? null);
}
/** Called only after verification. Never store payment method, customer, evidence, reason or free text. */
export function stripeReview(
  event: Stripe.Event,
  object: Stripe.Dispute | Stripe.Charge
): WebhookEvent {
  const notice = reviewNoticeSchema.parse({
    environment:
      event.livemode === true
        ? 'live'
        : event.livemode === false
          ? 'test'
          : null,
    accountScope: event.account ?? 'platform',
    eventId: event.id,
    kind: event.type,
    occurred: event.created,
    currency: object.currency.toUpperCase(),
    payment: id(object.payment_intent),
    ...(event.type === 'charge.refunded'
      ? {
          charge: object.id,
          amount: event.data.object.amount_refunded,
          original: object.amount,
        }
      : {
          charge: id((object as Stripe.Dispute).charge),
          amount: object.amount,
          dispute: object.id,
          status: object.status,
        }),
  });
  return {
    type: 'payment.review',
    reviewNotice: notice,
    providerData: { _eventId: event.id, _eventType: event.type },
  };
}
