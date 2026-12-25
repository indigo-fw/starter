import { ExistingCancellationState } from '../types/finite-access';
import {
  type ExistingBillerAdapter,
  type ExistingBillingRequest,
  existingBillingDigest,
} from './existing-billing-contract';

/** Customer requests queue in the new application's durable intent table. No legacy request or provider side effect occurs here. */
export function createExistingBillingQueue(): ExistingBillerAdapter {
  const pending = async (request: ExistingBillingRequest) => ({
    state: ExistingCancellationState.PENDING,
    evidenceSha256: existingBillingDigest({
      request,
      policy: 'queued-existing-cancellation-v1',
    }),
  });
  return Object.freeze({ cancel: pending, observe: pending });
}
