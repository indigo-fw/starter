import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import type { WebhookEvent } from '@/core-payments/types/payment';

export const checkoutReferenceSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-zA-Z0-9_:-]+$/);
export const checkoutInspectionStates = [
  'pending',
  'unknown',
  'accepted',
  'failed',
  'refunded',
  'trial',
] as const;
export type CheckoutInspectionState = (typeof checkoutInspectionStates)[number];
export interface CheckoutInspectionRequest {
  providerReference: string;
  paymentReference?: string;
  /** Server-owned target correlation, never a caller-supplied payment verdict. */
  expectedCheckoutId?: string;
}
export interface CheckoutInspection {
  providerReference: string;
  mode: 'subscription' | 'payment';
  metadata: Record<string, string>;
  state: CheckoutInspectionState;
  event?: WebhookEvent;
}

/** Processor observation for accounting after erasure. No user, URL or fulfilment event. */
export type ErasedCheckoutObservation = {
  providerReference: string;
  checkoutId: string | undefined;
  organizationId: string | undefined;
  planId: string | undefined;
  discountUsageId: string | undefined;
  exactFirstCharge: boolean;
} & (
  | { state: 'pending' | 'unknown' | 'failed' }
  | {
      state: 'accepted';
      interval: string | undefined;
      amountCents: number;
      currency: string;
      paymentReference: string;
    }
);

export function erasedCheckoutBinding(
  inspection: Pick<
    CheckoutInspection,
    'providerReference' | 'metadata' | 'mode'
  >
) {
  const { providerReference, metadata, mode } = inspection;
  return {
    providerReference,
    checkoutId: metadata.billingCheckoutId,
    organizationId: metadata.orgId,
    planId: metadata.planId,
    discountUsageId: metadata.discountUsageId,
    exactFirstCharge:
      mode === 'subscription' && metadata.exactFirstCharge === 'true',
  };
}
export function inspectionUnavailable(message: string): never {
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
}
