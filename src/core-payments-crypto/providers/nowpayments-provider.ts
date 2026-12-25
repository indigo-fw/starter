import {
  assertNowPaymentsCheckoutIdentity,
  inspectErasedNowPaymentsCheckout,
  inspectNowPaymentsCheckout,
} from '../lib/checkout-inspection';
import { TRPCError } from '@trpc/server';
import crypto from 'crypto';

import { getPaymentsDeps } from '@/core-payments/deps';
import {
  assertPaymentsAllowed,
  nowPaymentsConfig,
  nowPaymentsConfigured,
} from '@/core-payments/lib/payment-mode';
import {
  type TransactionRow,
  createTransaction,
  getTransaction,
  updateTransactionProvider,
  updateTransactionStatus,
} from '@/core-payments/lib/transaction-service';
import type {
  CheckoutParams,
  CheckoutResult,
  PaymentProvider,
  WebhookEvent,
} from '@/core-payments/types/payment';
import { TransactionStatus } from '@/core-payments/types/payment';
import { createLogger } from '@/core/lib/infra/logger';
import { checkoutCurrency, paymentCurrency } from '@/core/lib/payment-currency';
import { getServerAppUrl } from '@/lib/app-url-runtime';

const logger = createLogger('nowpayments');

function getIpnSecret(): string {
  const { ipnSecret } = nowPaymentsConfig();
  if (!ipnSecret) throw new Error('The NOWPayments IPN secret is not set');
  return ipnSecret;
}

/**
 * Sort object keys recursively for HMAC verification.
 */
function sortObject(obj: Record<string, unknown>): Record<string, unknown> {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const val = obj[key];
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      sorted[key] = sortObject(val as Record<string, unknown>);
    } else {
      sorted[key] = val;
    }
  }
  return sorted;
}

/**
 * Verify NOWPayments IPN HMAC-SHA512 signature.
 */
async function verifySignature(
  body: Record<string, unknown>,
  signatureHeader: string
): Promise<boolean> {
  const secret = getIpnSecret();
  const sorted = sortObject(body);
  const payload = JSON.stringify(sorted);

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  const computed = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const a = Buffer.from(computed);
  const b = Buffer.from(signatureHeader);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export class NowPaymentsProvider implements PaymentProvider {
  config = {
    id: 'nowpayments',
    name: 'NOWPayments',
    description: 'Cryptocurrency payments via NOWPayments',
    supportsRecurring: false,
    supportsOneTimePayments: true,
    enabled: nowPaymentsConfigured(),
    allowedIntervals: ['yearly'] as ('monthly' | 'yearly')[],
  };

  async createCheckout(params: CheckoutParams): Promise<CheckoutResult> {
    const sale =
      params.mode === 'payment' ? oneTimeSale(params) : yearlySale(params);

    assertPaymentsAllowed();
    const { apiBase, apiKey: key } = nowPaymentsConfig();
    if (!nowPaymentsConfigured())
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Crypto checkout credentials are incomplete',
      });
    const appUrl = new URL(getServerAppUrl());
    if (
      appUrl.username ||
      appUrl.password ||
      (appUrl.protocol !== 'https:' &&
        !(
          process.env.NODE_ENV !== 'production' &&
          appUrl.protocol === 'http:' &&
          ['127.0.0.1', 'localhost', '[::1]'].includes(appUrl.hostname)
        )) ||
      [params.successUrl, params.cancelUrl].some((value) => {
        const destination = new URL(value);
        return (
          destination.origin !== appUrl.origin ||
          !!destination.username ||
          !!destination.password
        );
      })
    )
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Checkout URLs must belong to the current site',
      });
    // Fixed here, so a repeated callback always describes the same term.
    const paidTime =
      sale.planId === null
        ? 0
        : ((await getPaymentsDeps().getPaidTimeElsewhere?.(
            sale.organizationId
          )) ?? 0);
    // Create local transaction record
    const orderId = await createTransaction({
      organizationId: sale.organizationId,
      providerId: 'nowpayments',
      amountCents: sale.priceCents,
      currency: sale.currency,
      planId: sale.planId,
      interval: sale.planId === null ? null : 'yearly',
      discountCodeId: (params.metadata?.discountCodeId as string) ?? null,
      discountAmountCents: sale.discountAmountCents,
      metadata: {
        ...(params.metadata as Record<string, unknown> | undefined),
        ...(paidTime > 0 && {
          paidUntil: new Date(Date.now() + paidTime).toISOString(),
        }),
      },
    });

    // Create NOWPayments invoice
    const response = await fetch(`${apiBase}/v1/invoice`, {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
      headers: {
        'x-api-key': key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        price_amount: sale.priceCents / 100,
        price_currency: sale.currency,
        order_id: orderId,
        order_description: sale.description,
        ipn_callback_url: new URL('/api/webhooks/nowpayments', appUrl).href,
        success_url: params.successUrl,
        cancel_url: params.cancelUrl,
      }),
    });

    if (!response.ok) {
      logger.error('NOWPayments invoice creation failed', {
        status: response.status,
        orderId,
      });
      // A processor or network failure can leave an invoice outstanding. Preserve it for review.
      if (
        response.status >= 400 &&
        response.status < 500 &&
        ![408, 409, 429].includes(response.status)
      )
        await updateTransactionStatus(
          orderId,
          TransactionStatus.FAILED,
          undefined,
          [TransactionStatus.PENDING]
        );
      throw new Error(`NOWPayments API error: ${response.status}`);
    }

    const data: unknown = await response.json();
    if (
      !data ||
      typeof data !== 'object' ||
      !('id' in data) ||
      !('invoice_url' in data) ||
      !(
        (typeof data.id === 'string' && /^[0-9]{1,40}$/.test(data.id)) ||
        (typeof data.id === 'number' &&
          Number.isSafeInteger(data.id) &&
          data.id > 0)
      ) ||
      typeof data.invoice_url !== 'string' ||
      data.invoice_url.length > 4096 ||
      !/^https:\/\/[^/]/i.test(data.invoice_url) ||
      /[\u0000-\u0020\u007f\\]/.test(data.invoice_url) ||
      !URL.canParse(data.invoice_url) ||
      new URL(data.invoice_url).username ||
      new URL(data.invoice_url).password
    )
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Invalid crypto invoice response',
      });

    // Update transaction with provider reference
    await updateTransactionProvider(orderId, String(data.id), { ...data });

    return {
      url: data.invoice_url,
      transactionId: orderId,
      providerId: 'nowpayments',
    };
  }

  async handleWebhook(request: Request): Promise<WebhookEvent> {
    const body = (await request.json()) as Record<string, unknown>;
    const signature = request.headers.get('x-nowpayments-sig');

    if (!signature) {
      throw new Error('Missing NOWPayments IPN signature');
    }

    const valid = await verifySignature(body, signature);
    if (!valid) {
      throw new Error('Invalid NOWPayments IPN signature');
    }

    const orderId = body.order_id as string;

    // Look up our transaction
    const tx = await getTransaction(orderId);

    if (!tx) {
      logger.warn('NOWPayments IPN for unknown order', { orderId });
      throw new Error(`Unknown order: ${orderId}`);
    }

    return this.mapVerifiedPayment(tx, body);
  }
  inspectCheckout(
    request: import('@/core-payments/types/payment').CheckoutInspectionRequest
  ) {
    return inspectNowPaymentsCheckout(request, (tx, body) =>
      this.mapVerifiedPayment(tx, body)
    );
  }
  inspectErasedCheckout(
    request: import('@/core-payments/types/payment').CheckoutInspectionRequest
  ) {
    return inspectErasedNowPaymentsCheckout(request);
  }
  private async mapVerifiedPayment(
    tx: TransactionRow,
    body: Record<string, unknown>
  ): Promise<WebhookEvent> {
    const paymentStatus = String(body.payment_status),
      orderId = tx.id;
    const checkoutMetadata = tx.rawRequest as Record<string, unknown> | null;
    const tracked = typeof checkoutMetadata?.billingCheckoutId === 'string';
    if (tracked) assertNowPaymentsCheckoutIdentity(tx, body);
    const oneTime = tx.planId === null;
    // Map NOWPayments status to our event types. IPNs arrive out of order and
    // are redelivered, so every status write is a compare-and-set on the
    // transaction row — the row is the state machine, the route's per-event
    // dedupe only stops exact replays. See the transition table in
    // `__tests__/nowpayments-provider.test.ts`.
    switch (paymentStatus) {
      case 'finished': {
        // Only `finished` means the full amount settled. `confirmed` is an
        // on-chain confirmation that can still be partial, so it must not
        // activate (it used to, and both IPNs activated the plan twice).
        // Resurrect from FAILED too: a signed `finished` after a slow
        // confirmation is real money. Never override REFUNDED.
        const won = await updateTransactionStatus(
          orderId,
          TransactionStatus.SUCCESSFUL,
          body,
          [TransactionStatus.PENDING, TransactionStatus.FAILED]
        );

        const settled = tracked ? await getTransaction(orderId) : tx;
        if (
          !won &&
          !(tracked && settled?.status === TransactionStatus.SUCCESSFUL)
        ) {
          if (tx.status === TransactionStatus.REFUNDED) {
            logger.error(
              'NOWPayments finished IPN for a refunded transaction — manual review needed',
              {
                orderId,
                paymentId: body.payment_id,
              }
            );
          }
          // Already SUCCESSFUL (a concurrent IPN won the CAS) — safe no-op.
          return noopEvent(tx, body);
        }

        if (
          tracked &&
          (!settled ||
            settled.status !== TransactionStatus.SUCCESSFUL ||
            settled.organizationId !== tx.organizationId ||
            settled.providerId !== tx.providerId ||
            settled.planId !== tx.planId ||
            (!oneTime && settled.interval !== 'yearly') ||
            settled.amountCents !== tx.amountCents ||
            settled.currency !== tx.currency ||
            (settled.rawRequest as Record<string, unknown> | null)
              ?.billingCheckoutId !== checkoutMetadata?.billingCheckoutId ||
            (settled.rawRequest as Record<string, unknown> | null)?.userId !==
              checkoutMetadata?.userId ||
            !(settled.updatedAt instanceof Date) ||
            !Number.isFinite(settled.updatedAt.getTime()))
        )
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Settled checkout term requires reconciliation',
          });
        if (tracked && settled)
          assertNowPaymentsCheckoutIdentity(settled, body);
        const periodStart = tracked && settled ? settled.updatedAt : new Date();

        if (oneTime)
          return {
            type: 'payment.completed',
            checkoutPaymentStatus: 'accepted',
            providerCheckoutReference: tx.id,
            organizationId: tx.organizationId,
            paymentReceipt: receiptOf(tx, periodStart),
            providerData: { ...body, metadata: checkoutMetadata },
          };
        const paidUntil = Date.parse(String(checkoutMetadata?.paidUntil));

        // Merge checkout metadata (contains discountUsageId etc.) into providerData
        return {
          type: 'subscription.activated',
          checkoutPaymentStatus: 'accepted',
          ...(tracked && {
            providerCheckoutReference: tx.id,
            providerSubscriptionId: 'nowpayments:' + tx.id,
            interval: 'yearly' as const,
          }),
          ...(tracked && {
            paymentReceipt: receiptOf(tx, periodStart),
          }),
          organizationId: tx.organizationId,
          planId: tx.planId ?? undefined,
          status: 'active',
          providerCustomerId: `np_org_${tx.organizationId}`,
          providerData: { ...body, ...checkoutMetadata },
          // A tracked payment starts its fixed term at recorded settlement, not invoice creation or retry time.
          periodStart,
          periodEnd: new Date(
            periodStart.getTime() +
              365 * 24 * 60 * 60 * 1000 +
              // Days left on a membership that will not renew are kept.
              Math.max(0, (paidUntil || 0) - periodStart.getTime())
          ),
        };
      }

      case 'partially_paid': {
        // Store the payload for support, keep waiting for the remainder.
        await updateTransactionStatus(
          orderId,
          TransactionStatus.PENDING,
          body,
          [TransactionStatus.PENDING]
        );
        logger.warn('NOWPayments partial payment received', {
          orderId,
          actuallyPaid: body.actually_paid,
          expectedAmount: body.price_amount,
        });
        return noopEvent(tx, body);
      }

      case 'failed':
      case 'expired': {
        // Only a still-pending payment can fail; a late failure must not
        // overwrite a SUCCESSFUL/REFUNDED row or notify a paying customer.
        const won = await updateTransactionStatus(
          orderId,
          TransactionStatus.FAILED,
          body,
          [TransactionStatus.PENDING]
        );
        if (!won) {
          logger.warn(
            'NOWPayments failed/expired IPN did not match a pending transaction (ignored)',
            {
              orderId,
              paymentStatus,
              currentStatus: tx.status,
            }
          );
          return noopEvent(tx, body);
        }

        return {
          type: 'payment.failed',
          checkoutPaymentStatus: 'failed',
          ...(tracked && { providerCheckoutReference: tx.id }),
          organizationId: tx.organizationId,
          planId: tx.planId ?? undefined,
          providerData: oneTime
            ? { ...body, metadata: checkoutMetadata }
            : { ...body, ...checkoutMetadata },
        };
      }

      case 'refunded': {
        // Refund only a real charge (PENDING covers a refund issued before our
        // `finished` arrived); never resurrect a FAILED row or re-refund.
        const stored = tx.rawResponse as Record<string, unknown> | null;
        const paidAt =
          tx.status === TransactionStatus.SUCCESSFUL
            ? tx.updatedAt
            : // A redelivery after a failed one finds the row already refunded.
              tx.status === TransactionStatus.REFUNDED &&
                typeof stored?.settledAt === 'string'
              ? new Date(stored.settledAt)
              : null;
        const won = await updateTransactionStatus(
          orderId,
          TransactionStatus.REFUNDED,
          { ...body, ...(paidAt && { settledAt: paidAt.toISOString() }) },
          [TransactionStatus.PENDING, TransactionStatus.SUCCESSFUL]
        );
        if (!won && !(tracked && paidAt)) {
          logger.warn(
            'NOWPayments refunded IPN did not match a pending/successful transaction (ignored)',
            {
              orderId,
              currentStatus: tx.status,
            }
          );
          return noopEvent(tx, body);
        }

        // Refunded before it ever settled: only the open checkout has to end.
        if (tracked && !paidAt)
          return {
            type: 'payment.failed',
            checkoutPaymentStatus: 'failed',
            providerCheckoutReference: tx.id,
            organizationId: tx.organizationId,
            planId: tx.planId ?? undefined,
            providerData: oneTime
              ? { ...body, metadata: checkoutMetadata }
              : { ...body, ...checkoutMetadata },
          };
        return {
          type: 'payment.refunded',
          organizationId: tx.organizationId,
          planId: tx.planId ?? undefined,
          ...(tracked &&
            paidAt && {
              checkoutPaymentStatus: 'refunded' as const,
              paymentReceipt: receiptOf(tx, paidAt),
              ...(!oneTime && {
                endsPaidTerm: true as const,
                providerSubscriptionId: 'nowpayments:' + tx.id,
              }),
            }),
          providerData: {
            ...body,
            ...(oneTime
              ? { metadata: checkoutMetadata }
              : { userId: checkoutMetadata?.userId }),
            amountRefunded: tx.amountCents,
          },
        };
      }

      default:
        // waiting / confirming / confirmed / sending: progress only. Record
        // the latest payload while pending so support can see where a stuck
        // payment is.
        await updateTransactionStatus(
          orderId,
          TransactionStatus.PENDING,
          body,
          [TransactionStatus.PENDING]
        );
        logger.info('NOWPayments IPN progress status', {
          paymentStatus,
          orderId,
        });
        return noopEvent(tx, body);
    }
  }
}

function receiptOf(tx: TransactionRow, paidAt: Date) {
  return {
    reference: 'nowpayments:' + tx.id,
    amountCents: tx.amountCents,
    currency: tx.currency,
    paidAt,
  };
}

interface Sale {
  organizationId: string;
  priceCents: number;
  discountAmountCents: number;
  currency: string;
  /** Null for a one-time purchase. */
  planId: string | null;
  description: string;
}

function yearlySale(params: CheckoutParams): Sale {
  if (params.mode === 'payment') throw new Error('Not a membership checkout');
  if (params.interval !== 'yearly')
    throw new Error('NOWPayments only supports yearly interval');
  const plan = getPaymentsDeps().getPlan(params.planId);
  if (!plan) throw new Error(`Plan not found: ${params.planId}`);
  const currency = checkoutCurrency(plan.currency, params.currency);
  if (plan.priceYearly <= 0)
    throw new Error('Cannot checkout free plan with crypto');
  // Use discounted price if available
  const priceCents = params.finalPriceCents ?? plan.priceYearly;
  if (
    !Number.isSafeInteger(priceCents) ||
    priceCents <= 0 ||
    priceCents > plan.priceYearly ||
    priceCents > 2147483647
  )
    throw new Error('Invalid crypto checkout price');
  return {
    organizationId: params.organizationId,
    priceCents,
    discountAmountCents: plan.priceYearly - priceCents,
    currency,
    planId: params.planId,
    description: `${plan.name} plan (yearly)`,
  };
}

function oneTimeSale(params: CheckoutParams): Sale {
  const { orgId, billingCheckoutId } = params.metadata ?? {};
  const priceCents = params.finalPriceCents;
  // The callback is matched to this buyer and quote, so both must be known now.
  if (
    typeof orgId !== 'string' ||
    typeof billingCheckoutId !== 'string' ||
    !priceCents ||
    !Number.isSafeInteger(priceCents) ||
    priceCents <= 0 ||
    priceCents > 2147483647
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Crypto purchase needs its buyer and price',
    });
  return {
    organizationId: orgId,
    priceCents,
    discountAmountCents: 0,
    currency: paymentCurrency(params.currency),
    planId: null,
    description:
      (params.mode === 'payment' && params.productName) || 'One-time purchase',
  };
}

/**
 * An event the subscription handler treats as a no-op: `subscription.updated`
 * without a `providerSubscriptionId` bails before touching anything. Used for
 * progress IPNs and for transitions the CAS rejected, so the route still
 * records the delivery and answers 200 without activating or notifying.
 */
function noopEvent(
  tx: TransactionRow,
  body: Record<string, unknown>
): WebhookEvent {
  return {
    type: 'subscription.updated',
    organizationId: tx.organizationId,
    providerData: body,
  };
}
