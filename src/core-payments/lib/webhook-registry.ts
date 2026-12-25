/**
 * One-time payment webhook routing registry.
 *
 * Checkouts tag their sessions with a `metadata.type` ('store_order',
 * 'token_pack', …). Modules register a handler for their type at server init
 * (from their `config/deps/*` wiring); provider webhook routes look the type
 * up here instead of hardcoding per-module branches — new one-time purchase
 * flows (donations, gift cards, credits) plug in without editing any
 * provider route.
 *
 * Handlers run AFTER signature verification and the idempotency claim. A
 * handler that throws makes the route return 500 and release the claim, so
 * the provider retries. Explicit purchase types without a handler fail for
 * retry; only untyped events fall through to subscription handling.
 *
 * `dispatchPaymentEvent()` is that routing as one function: it is what the
 * reconciliation sweep calls to fulfil a recovered payment, so recovery and
 * a live webhook can never drift apart. The provider routes still inline the
 * same two branches today; they can switch to the helper without behaviour
 * change once `PaymentsDeps.handleSubscriptionWebhookEvent` is wired.
 */
import { TRPCError } from '@trpc/server';

import { getPaymentsDeps } from '@/core-payments/deps';
import type { WebhookEvent } from '@/core-payments/types/payment';
import { registerMemoryStat } from '@/core/lib/infra/memory-stats';

export interface PaymentWebhookContext {
  event: WebhookEvent;
  providerId: string;
  /** Provider event ID (already recorded in the idempotency table) */
  eventId: string;
  /** Checkout metadata echoed back by the provider */
  metadata: Record<string, string>;
}

export type PaymentWebhookHandler = (
  ctx: PaymentWebhookContext
) => Promise<Record<string, unknown> | void>;

// Startup and separately bundled webhook routes share the same registrations.
const REGISTRY_KEY = Symbol.for('indigo.paymentWebhookHandlers');
const runtime = globalThis as typeof globalThis & {
  [REGISTRY_KEY]?: Map<string, PaymentWebhookHandler>;
};
const handlers = (runtime[REGISTRY_KEY] ??= new Map<
  string,
  PaymentWebhookHandler
>());
registerMemoryStat('paymentWebhookHandlers', () => handlers.size);

/** Register the handler for a checkout `metadata.type`. Last write wins. */
export function registerPaymentWebhookHandler(
  metadataType: string,
  handler: PaymentWebhookHandler
): void {
  if (
    !/^[a-z][a-z0-9_-]{0,63}$/.test(metadataType) ||
    typeof handler !== 'function'
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid payment webhook registration',
    });
  if (!handlers.has(metadataType) && handlers.size >= 64)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Too many payment webhook registrations',
    });
  handlers.set(metadataType, handler);
}

export function getPaymentWebhookHandler(
  metadataType: string | undefined
): PaymentWebhookHandler | undefined {
  return metadataType ? handlers.get(metadataType) : undefined;
}

/** An explicit purchase type must never fall through to unrelated subscription handling. */
export function requirePaymentWebhookHandler(
  metadataType: string
): PaymentWebhookHandler {
  const handler = getPaymentWebhookHandler(metadataType);
  if (!handler)
    throw new TRPCError({
      code: 'NOT_IMPLEMENTED',
      message: 'No payment webhook handler for purchase type: ' + metadataType,
    });
  return handler;
}

/** Reset the registry. Primary use is in tests. */
export function clearPaymentWebhookHandlers(): void {
  handlers.clear();
}

/** The checkout metadata a provider echoed back on the event, if any. */
export function readEventMetadata(event: WebhookEvent): Record<string, string> {
  const metadata = event.providerData?.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
    return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(
    metadata as Record<string, unknown>
  )) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

export interface DispatchPaymentEventParams {
  event: WebhookEvent;
  providerId: string;
  /** Idempotency key already claimed by the caller (provider event id, or `reconcile:<txId>`). */
  eventId: string;
}

/**
 * Route a verified, claimed payment event the way the provider webhook routes
 * do: the required one-time handler for explicit `metadata.type`, else the subscription
 * handler injected through `PaymentsDeps`. Throws when nothing can take the
 * event — swallowing it would report success for a payment nobody fulfilled,
 * so the caller must release its claim and surface the failure.
 */
export async function dispatchPaymentEvent({
  event,
  providerId,
  eventId,
}: DispatchPaymentEventParams): Promise<Record<string, unknown> | void> {
  if (event.type === 'payment.review')
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Review events require the dedicated payment inbox',
    });
  const metadata = readEventMetadata(event);
  if (metadata.type !== undefined) {
    const oneTimeHandler = requirePaymentWebhookHandler(metadata.type);
    return oneTimeHandler({ event, providerId, eventId, metadata });
  }

  const handleSubscriptionWebhookEvent =
    getPaymentsDeps().handleSubscriptionWebhookEvent;
  if (!handleSubscriptionWebhookEvent) {
    throw new TRPCError({
      code: 'NOT_IMPLEMENTED',
      message:
        `No handler for payment event '${event.type}' (metadata.type=${metadata.type ?? 'none'}) — ` +
        'register one with registerPaymentWebhookHandler() or wire PaymentsDeps.handleSubscriptionWebhookEvent',
    });
  }
  await handleSubscriptionWebhookEvent({ event, providerId });
}
