import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

import { getPaymentsDeps } from '@/core-payments/deps';
import {
  createTransaction,
  getTransaction,
  updateTransactionStatus,
} from '@/core-payments/lib/transaction-service';
import {
  type BillingInterval,
  type CheckoutParams,
  DiscountType,
  type PaymentProvider,
  type PaymentProviderConfig,
  TransactionStatus,
  type WebhookEvent,
} from '@/core-payments/types/payment';
import { checkoutCurrency } from '@/core/lib/payment-currency';
import { db } from '@/server/db';

const MAX_BODY_BYTES = 8192;
const intervals = ['monthly', 'quarterly', 'yearly'] as const;
const metadataSchema = z
  .record(z.string().max(64), z.string().max(512))
  .refine((value) => Object.keys(value).length <= 16);
const receiptSchema = z
  .object({
    localTestCheckout: z.literal(1),
    test: z.literal(true).optional(),
    organizationId: z.string().uuid(),
    planId: z.string().min(1).max(50),
    interval: z.enum(intervals),
    amountCents: z.number().int().min(1).max(2147483647),
    currency: z.string().regex(/^[a-z]{3}$/),
    start: z.string().datetime(),
    end: z.string().datetime(),
    metadata: metadataSchema,
    successUrl: z.string().url().max(2048),
    cancelUrl: z.string().url().max(2048),
  })
  .strict();
const packReceiptSchema = z
  .object({
    localTestCheckout: z.literal(1),
    test: z.literal(true).optional(),
    mode: z.literal('payment'),
    organizationId: z.string().uuid(),
    amountCents: z.number().int().min(1).max(2147483647),
    currency: z.string().regex(/^[a-z]{3}$/),
    metadata: metadataSchema,
    successUrl: z.string().url().max(2048),
    cancelUrl: z.string().url().max(2048),
  })
  .strict();
const eventSchema = z
  .object({
    version: z.literal(1),
    checkoutId: z.string().uuid(),
    eventId: z.string().uuid(),
    at: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    outcome: z.enum(['approved', 'refunded', 'failed']).optional(),
  })
  .strict();

function invalid(message: string): never {
  throw new TRPCError({ code: 'BAD_REQUEST', message });
}
function isolatedDatabase(): string {
  let name: string | undefined;
  try {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (
      ['postgres:', 'postgresql:'].includes(url.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
      /^\/indigo_(?:test|preview|compiled)_[a-z0-9_]+$/.test(url.pathname)
    )
      name = url.pathname.slice(1);
  } catch {
    /* Unconfigured URLs cannot authorize test settlement. */
  }
  if (
    !name ||
    process.env.MOCK_AI !== 'true' ||
    process.env.EMAIL_DRY_RUN !== '1' ||
    process.env.STRIPE_SECRET_KEY ||
    process.env.NOWPAYMENTS_API_KEY ||
    process.env.NOWPAYMENTS_TEST_API_KEY ||
    process.env.INOVIO_TEST_USERNAME
  )
    throw new TRPCError({
      code: 'FORBIDDEN',
      message:
        'Local payment fixtures require an isolated synthetic database and disabled real services',
    });
  return name;
}
function localUrl(raw: string): URL {
  let result: URL;
  try {
    result = new URL(raw);
  } catch {
    return invalid('Invalid local payment URL');
  }
  if (
    !['http:', 'https:'].includes(result.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(result.hostname) ||
    result.username ||
    result.password ||
    result.hash
  )
    invalid('Payment fixture URLs must stay on loopback');
  return result;
}
async function boundedText(request: Request): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return invalid('Missing local payment body');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new TRPCError({
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Local payment body is too large',
        });
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return invalid('Invalid local payment encoding');
  }
}

export interface LocalPaymentProviderOptions {
  allowTokenPacks?: boolean;
  /** Synthetic, checkout-bound fixed first prices only. No recurring discount simulation. */
  allowFixedFirstCharges?: boolean;
  /** A real provider ID may be substituted only by the test's mocked registry. No automatic registration. */
  providerId?: string;
  merchantOrigin: string;
  signingSecret: string;
  periodEnd: (start: Date, interval: BillingInterval) => Date;
  now?: () => Date;
}

/** Explicit test adapter. It cannot configure, contact or activate a real merchant. */
export class LocalPaymentProvider implements PaymentProvider {
  readonly syntheticMerchant = true;
  readonly config: PaymentProviderConfig;
  private readonly database: string;
  private readonly origin: string;
  private readonly fixedFirstCharges: boolean;
  private readonly key: Buffer;
  private readonly clock: () => Date;
  private readonly termEnd: LocalPaymentProviderOptions['periodEnd'];

  constructor(options: LocalPaymentProviderOptions) {
    this.database = isolatedDatabase();
    this.fixedFirstCharges = options.allowFixedFirstCharges === true;
    const origin = localUrl(options.merchantOrigin);
    if (origin.pathname !== '/' || origin.search)
      invalid('Expected a local merchant origin');
    if (!/^[a-f0-9]{64,128}$/.test(options.signingSecret))
      invalid('Invalid local payment signing key');
    const providerId = z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,49}$/)
      .safeParse(options.providerId ?? 'local-test');
    if (!providerId.success) invalid('Invalid local payment provider ID');
    this.origin = origin.origin;
    this.key = Buffer.from(options.signingSecret, 'hex');
    this.clock = options.now ?? (() => new Date());
    this.termEnd = options.periodEnd;
    this.config = {
      id: providerId.data,
      name: 'Local test merchant',
      description: 'Synthetic payments only',
      enabled: true,
      supportsRecurring: true,
      supportsOneTimePayments: options.allowTokenPacks === true,
      allowedIntervals: [...intervals],
    };
  }

  private async storage(): Promise<void> {
    if (isolatedDatabase() !== this.database)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Local payment database changed',
      });
    const [current] = await db.execute<{ name: string }>(
      sql`SELECT current_database() AS name LIMIT 1`
    );
    if (current?.name !== this.database)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message:
          'Local payment connection is not the declared synthetic database',
      });
  }

  private signature(body: string): Buffer {
    return createHmac('sha256', this.key)
      .update(
        'indigo-local-payment-v1\n' +
          this.database +
          '\n' +
          this.config.id +
          '\n' +
          this.origin +
          '\n' +
          body
      )
      .digest();
  }

  async createCheckout(params: CheckoutParams) {
    await this.storage();
    if (params.mode === 'payment') {
      if (!this.config.supportsOneTimePayments)
        throw new TRPCError({
          code: 'NOT_IMPLEMENTED',
          message: 'Token packs are not enabled in this isolated test adapter',
        });
      const value = packReceiptSchema.safeParse({
        localTestCheckout: 1,
        mode: 'payment',
        organizationId: params.metadata?.orgId,
        amountCents: params.finalPriceCents,
        currency: checkoutCurrency(params.currency, params.currency),
        metadata: params.metadata ?? {},
        successUrl: params.successUrl,
        cancelUrl: params.cancelUrl,
      });
      if (!value.success || value.data.metadata.type !== 'token_pack')
        invalid('Invalid isolated token-pack checkout');
      localUrl(value.data.successUrl);
      localUrl(value.data.cancelUrl);
      const id = await createTransaction({
        organizationId: value.data.organizationId,
        providerId: this.config.id,
        amountCents: value.data.amountCents,
        currency: value.data.currency,
        planId: null,
        interval: null,
        metadata: value.data,
      });
      return {
        url: this.origin + '/checkout/' + id,
        providerId: this.config.id,
        transactionId: id,
      };
    }
    if (params.discount && !this.fixedFirstCharges)
      throw new TRPCError({
        code: 'NOT_IMPLEMENTED',
        message: 'Local first-charge simulation is disabled',
      });
    const plan = getPaymentsDeps().getPlan(params.planId);
    if (!plan)
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Local payment plan not found',
      });
    const regular =
      params.interval === 'monthly'
        ? plan.priceMonthly
        : params.interval === 'quarterly'
          ? plan.priceQuarterly
          : plan.priceYearly;
    if (
      regular === undefined ||
      (params.originalPriceCents !== undefined &&
        params.originalPriceCents !== regular)
    )
      invalid('Local payment quote differs from the configured plan');
    let amount = regular;
    if (params.discount) {
      const quote = z
        .strictObject({
          type: z.literal(DiscountType.FIXED_PRICE),
          value: z.number().int().min(1).max(regular),
        })
        .safeParse(params.discount);
      const binding = z
        .object({
          userId: z.uuid(),
          billingCheckoutId: z.uuid(),
          discountUsageId: z.uuid(),
          discountCodeId: z.uuid(),
          exactFirstCharge: z.literal('true'),
        })
        .safeParse(params.metadata);
      if (
        !quote.success ||
        !binding.success ||
        params.originalPriceCents !== regular ||
        params.finalPriceCents !== quote.data.value
      )
        invalid('Invalid local first-charge quote');
      amount = quote.data.value;
    } else if (
      params.metadata?.exactFirstCharge !== undefined ||
      params.metadata?.discountUsageId !== undefined ||
      params.metadata?.discountCodeId !== undefined ||
      (params.finalPriceCents !== undefined &&
        params.finalPriceCents !== regular)
    )
      invalid('Local payment quote differs from the configured plan');
    localUrl(params.successUrl);
    localUrl(params.cancelUrl);
    const start = this.clock(),
      end = this.termEnd(new Date(start), params.interval);
    if (
      !Number.isFinite(start.getTime()) ||
      !Number.isFinite(end.getTime()) ||
      end <= start ||
      end.getTime() - start.getTime() > 367 * 86400000
    )
      invalid('Invalid local subscription period');
    const parsed = receiptSchema.safeParse({
      localTestCheckout: 1,
      organizationId: params.organizationId,
      planId: plan.id,
      interval: params.interval,
      amountCents: amount,
      currency: checkoutCurrency(plan.currency, params.currency),
      start: start.toISOString(),
      end: end.toISOString(),
      metadata: params.metadata ?? {},
      successUrl: params.successUrl,
      cancelUrl: params.cancelUrl,
    });
    if (!parsed.success) invalid('Invalid local checkout parameters');
    if (parsed.data.metadata.type !== undefined)
      invalid('One-time metadata is not a local subscription');
    const id = await createTransaction({
      organizationId: parsed.data.organizationId,
      providerId: this.config.id,
      amountCents: parsed.data.amountCents,
      currency: parsed.data.currency,
      planId: parsed.data.planId,
      interval: parsed.data.interval,
      metadata: parsed.data,
    });
    return {
      url: this.origin + '/checkout/' + id,
      providerId: this.config.id,
      transactionId: id,
    };
  }

  async inspectCheckout(
    request: import('../types/payment').CheckoutInspectionRequest
  ): Promise<import('../types/payment').CheckoutInspection> {
    await this.storage();
    const id = z.string().uuid().parse(request.providerReference),
      row = await getTransaction(id);
    if (!row || row.providerId !== this.config.id)
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Isolated processor checkout not found',
      });
    const parsed = z
      .union([receiptSchema, packReceiptSchema])
      .safeParse(row.rawRequest);
    if (
      !parsed.success ||
      parsed.data.organizationId !== row.organizationId ||
      parsed.data.amountCents !== row.amountCents ||
      parsed.data.currency !== row.currency
    )
      invalid('Isolated receipt differs from the stored transaction');
    const value = parsed.data,
      isPack = 'mode' in value;
    if (
      isPack
        ? row.planId !== null || row.interval !== null
        : value.planId !== row.planId || value.interval !== row.interval
    )
      invalid('Isolated checkout terms differ');
    const metadata = isPack
        ? value.metadata
        : {
            ...value.metadata,
            orgId: value.organizationId,
            planId: value.planId,
          },
      base = {
        providerReference: id,
        mode: isPack ? ('payment' as const) : ('subscription' as const),
        metadata,
      };
    if (row.status === TransactionStatus.PENDING)
      return { ...base, state: 'pending' };
    if (row.status === TransactionStatus.FAILED)
      return {
        ...base,
        state: 'failed',
        event: {
          type: 'payment.failed',
          checkoutPaymentStatus: 'failed',
          organizationId: row.organizationId,
          planId: isPack ? undefined : value.planId,
          providerData: { metadata },
        },
      };
    if (
      row.status !== TransactionStatus.SUCCESSFUL &&
      row.status !== TransactionStatus.REFUNDED
    )
      return { ...base, state: 'unknown' };
    const receipt = {
      reference: 'local-test:' + row.id,
      amountCents: row.amountCents,
      currency: row.currency,
      paidAt: row.updatedAt,
    };
    if (isPack) {
      const refunded = row.status === TransactionStatus.REFUNDED,
        state = refunded ? ('refunded' as const) : ('accepted' as const);
      return {
        ...base,
        state,
        event: {
          type: refunded ? 'payment.refunded' : 'payment.completed',
          checkoutPaymentStatus: state,
          paymentReceipt: receipt,
          organizationId: row.organizationId,
          providerData: { metadata },
        },
      };
    }
    if (row.status === TransactionStatus.REFUNDED)
      return { ...base, state: 'unknown' };
    return {
      ...base,
      state: 'accepted',
      event: {
        type: 'subscription.activated',
        checkoutPaymentStatus: 'accepted',
        paymentReceipt: receipt,
        organizationId: row.organizationId,
        planId: value.planId,
        interval: value.interval,
        status: 'active',
        providerSubscriptionId: 'local-test:' + row.id,
        providerCustomerId: 'local-test:' + row.organizationId,
        periodStart: new Date(value.start),
        periodEnd: new Date(value.end),
        providerData: { ...metadata, amountCents: row.amountCents },
      },
    };
  }

  /** Used by the isolated fake merchant, never by a customer-facing payment endpoint. */
  webhook(
    checkoutId: string,
    eventId = crypto.randomUUID(),
    outcome: 'approved' | 'refunded' | 'failed' = 'approved'
  ): Request {
    if (isolatedDatabase() !== this.database)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Local payment database changed',
      });
    const payload = eventSchema.safeParse({
      version: 1,
      checkoutId,
      eventId,
      at: this.clock().getTime(),
      ...(outcome !== 'approved' && { outcome }),
    });
    if (!payload.success) invalid('Invalid local payment event');
    const body = JSON.stringify(payload.data);
    return new Request(this.origin + '/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-local-payment-signature': this.signature(body).toString('hex'),
      },
      body,
    });
  }

  async handleWebhook(request: Request): Promise<WebhookEvent> {
    if (request.method !== 'POST') invalid('Expected a local payment POST');
    const body = await boundedText(request),
      signature = request.headers.get('x-local-payment-signature');
    if (
      !signature ||
      !/^[a-f0-9]{64}$/.test(signature) ||
      !timingSafeEqual(Buffer.from(signature, 'hex'), this.signature(body))
    )
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'Invalid local payment signature',
      });
    let decoded: unknown;
    try {
      decoded = JSON.parse(body);
    } catch {
      return invalid('Invalid local payment JSON');
    }
    const parsed = eventSchema.safeParse(decoded);
    if (
      !parsed.success ||
      Math.abs(this.clock().getTime() - parsed.data.at) > 300000
    )
      invalid('Invalid or stale local payment event');
    await this.storage();
    const row = await getTransaction(parsed.data.checkoutId);
    if (!row || row.providerId !== this.config.id)
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Local checkout not found',
      });
    const receipt = z
      .union([receiptSchema, packReceiptSchema])
      .safeParse(row.rawRequest);
    if (
      !receipt.success ||
      receipt.data.organizationId !== row.organizationId ||
      ('mode' in receipt.data
        ? row.planId !== null || row.interval !== null
        : receipt.data.planId !== row.planId ||
          receipt.data.interval !== row.interval) ||
      receipt.data.amountCents !== row.amountCents ||
      receipt.data.currency !== row.currency
    )
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Local payment receipt differs from its transaction',
      });

    if ('mode' in receipt.data) {
      const value = receipt.data,
        outcome = parsed.data.outcome ?? 'approved';
      const packEvent = (
        type: 'payment.completed' | 'payment.refunded' | 'payment.failed'
      ): WebhookEvent => ({
        type,
        providerCheckoutReference: row.id,
        checkoutPaymentStatus:
          type === 'payment.completed'
            ? 'accepted'
            : type === 'payment.refunded'
              ? 'refunded'
              : 'failed',
        ...(type !== 'payment.failed' && {
          paymentReceipt: {
            reference: 'local-test:' + row.id,
            amountCents: value.amountCents,
            currency: value.currency,
            paidAt: new Date(parsed.data.at),
          },
        }),
        organizationId: value.organizationId,
        providerData: {
          _eventId: 'local-test:' + parsed.data.eventId,
          metadata: value.metadata,
        },
      });
      if (outcome === 'refunded' || row.status === TransactionStatus.REFUNDED) {
        if (row.status !== TransactionStatus.REFUNDED)
          await updateTransactionStatus(
            row.id,
            TransactionStatus.REFUNDED,
            { localTestRefunded: 1, eventId: parsed.data.eventId },
            [
              TransactionStatus.PENDING,
              TransactionStatus.SUCCESSFUL,
              TransactionStatus.FAILED,
            ]
          );
        return packEvent('payment.refunded');
      }
      if (outcome === 'failed') {
        await updateTransactionStatus(
          row.id,
          TransactionStatus.FAILED,
          { localTestFailed: 1, eventId: parsed.data.eventId },
          [TransactionStatus.PENDING]
        );
        return packEvent('payment.failed');
      }
    }
    if (
      !('mode' in receipt.data) &&
      parsed.data.outcome &&
      parsed.data.outcome !== 'approved'
    )
      invalid('Only pack payments support synthetic failure and refund events');
    if (row.status !== TransactionStatus.SUCCESSFUL) {
      const changed = await updateTransactionStatus(
        row.id,
        TransactionStatus.SUCCESSFUL,
        { localTestApproved: 1, eventId: parsed.data.eventId },
        'mode' in receipt.data
          ? [TransactionStatus.PENDING, TransactionStatus.FAILED]
          : [TransactionStatus.PENDING]
      );
      if (
        !changed &&
        (await getTransaction(row.id))?.status !== TransactionStatus.SUCCESSFUL
      )
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Local payment cannot settle this transaction',
        });
    }
    const value = receipt.data;
    if ('mode' in value)
      return {
        type: 'payment.completed',
        providerCheckoutReference: row.id,
        checkoutPaymentStatus: 'accepted',
        paymentReceipt: {
          reference: 'local-test:' + row.id,
          amountCents: value.amountCents,
          currency: value.currency,
          paidAt: new Date(parsed.data.at),
        },
        organizationId: value.organizationId,
        providerData: {
          _eventId: 'local-test:' + parsed.data.eventId,
          metadata: value.metadata,
        },
      };
    const exact = value.metadata.exactFirstCharge === 'true';
    const settled = await getTransaction(row.id);
    if (
      !settled ||
      (exact &&
        (settled.status !== TransactionStatus.SUCCESSFUL ||
          settled.organizationId !== row.organizationId ||
          settled.providerId !== row.providerId ||
          settled.amountCents !== row.amountCents ||
          settled.currency !== row.currency ||
          settled.planId !== row.planId ||
          settled.interval !== row.interval))
    )
      invalid('Local first-charge settlement changed');
    return {
      type: 'subscription.activated',
      // Without a receipt a plan with rolling grants would credit no tokens.
      ...(settled.amountCents > 0 && {
        paymentReceipt: {
          reference: 'local-test:' + row.id,
          amountCents: settled.amountCents,
          currency: settled.currency,
          paidAt: settled.updatedAt,
        },
      }),
      providerCheckoutReference: row.id,
      checkoutPaymentStatus: 'accepted',
      organizationId: value.organizationId,
      planId: value.planId,
      interval: value.interval,
      providerSubscriptionId: 'local-test:' + row.id,
      providerCustomerId: 'local-test:' + value.organizationId,
      status: 'active',
      periodStart: new Date(value.start),
      periodEnd: new Date(value.end),
      providerData: {
        _eventId: 'local-test:' + parsed.data.eventId,
        amountCents: value.amountCents,
        userId: value.metadata.userId,
        metadata: value.metadata,
      },
    };
  }
}
