import { failedEvents, settledEvents } from './card-events';
import { resolveCardPayment } from './card-payment';
import { getCardPayment } from './card-state';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import type {
  CheckoutInspection,
  CheckoutInspectionRequest,
} from '@/core-payments/types/payment';

/** Staff review of a checkout. An open payment is looked up at the gateway first. */
export async function inspectCardPayment({
  providerReference,
  expectedCheckoutId,
}: CheckoutInspectionRequest): Promise<CheckoutInspection> {
  const stored = await getCardPayment(providerReference);
  const payment = stored && (await resolveCardPayment(stored));
  const request = z
    .object({
      mode: z.enum(['subscription', 'payment']),
      metadata: z.record(z.string(), z.string()),
    })
    .safeParse(payment?.request);
  if (
    !payment ||
    !request.success ||
    (expectedCheckoutId !== undefined &&
      request.data.metadata.billingCheckoutId !== expectedCheckoutId)
  )
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Card payment not found',
    });
  const base = {
    providerReference,
    mode: request.data.mode,
    metadata: {
      ...request.data.metadata,
      orgId: payment.organizationId,
      ...(payment.planId && { planId: payment.planId }),
    },
  };
  const { stage } = payment.state;
  if (stage === 'settled' || stage === 'declined') {
    const [event] =
      stage === 'settled' ? settledEvents(payment) : failedEvents(payment);
    if (event)
      return {
        ...base,
        state: stage === 'settled' ? 'accepted' : 'failed',
        event: {
          ...event,
          providerData: { ...event.providerData, metadata: base.metadata },
        },
      };
  }
  return { ...base, state: stage === 'created' ? 'pending' : 'unknown' };
}
