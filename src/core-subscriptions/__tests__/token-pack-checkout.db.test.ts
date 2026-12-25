import { TRPCError } from '@trpc/server';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

import { LocalPaymentProvider } from '@/core-payments/testing/local-payment-provider';
import { DiscountType, type WebhookEvent } from '@/core-payments/types/payment';
import {
  getSubscriptionsDeps,
  setSubscriptionsDeps,
} from '@/core-subscriptions/deps';
import { setBillingConfig } from '@/core-subscriptions/lib/billing-config';
import { resumeCheckout } from '@/core-subscriptions/lib/checkout-resume';
import { packLedgerMatches } from '@/core-subscriptions/lib/pack-ledger-evidence';
import {
  createSubscriptionCheckout,
  createTokenPackCheckout,
  readSubscriptionCheckout,
} from '@/core-subscriptions/lib/subscription-checkout';
import {
  eraseSubscriptionCheckoutIdentity,
  exportTokenPackPayments,
  registerSubscriptionCheckoutPrivacy,
} from '@/core-subscriptions/lib/subscription-checkout-privacy';
import { handleTokenPackWebhookEvent } from '@/core-subscriptions/lib/token-grants';
import {
  addTokens,
  deductTokens,
  getTokenBalanceRecord,
} from '@/core-subscriptions/lib/token-service';
import {
  saasSubscriptionCheckouts as checkouts,
  saasTokenPackReceipts as receipts,
  saasDiscountCodes,
  saasSubscriptions,
  saasTokenTransactions,
} from '@/core-subscriptions/schema/subscriptions';
import { SubscriptionStatus } from '@/core-subscriptions/types/billing';
import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import {
  clearHooks,
  registerHook,
  runGuard,
  runHook,
} from '@/core/lib/module/module-hooks';
import { db } from '@/server/db';
import { session, user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';

const finalize = vi.hoisted(() => ({ fail: false }));
vi.mock('@/core-subscriptions/lib/discount-service', async (load) => {
  const real =
    await load<typeof import('@/core-subscriptions/lib/discount-service')>();
  return {
    ...real,
    finalizeUsage: async (...args: Parameters<typeof real.finalizeUsage>) => {
      if (finalize.fail) throw new Error('Synthetic discount failure');
      return real.finalizeUsage(...args);
    },
  };
});

const pack = {
  id: 'small',
  name: 'Small',
  tokens: 1000,
  priceCents: 900,
  currency: 'usd',
};
const notify = vi.fn(),
  conversion = vi.fn(),
  refund = vi.fn();
let rejectCredit = false;
beforeEach(() => {
  clearHooks();
  notify.mockClear();
  conversion.mockClear();
  refund.mockClear();
  rejectCredit = false;
  setBillingConfig({ mode: 'subscription-tokens', tokenPacks: [pack] });
  setSubscriptionsDeps({
    getPlans: () => [],
    getPlan: () => undefined,
    getPlanByProviderPriceId: () => undefined,
    getProviderPriceId: () => null,
    resolveOrgId: async (id, userId) => id ?? userId,
    sendOrgNotification: notify,
    enqueueTemplateEmail: async () => {},
    broadcastEvent: () => {},
  });
  registerHook('payment.conversion', conversion);
  registerHook('payment.refund', refund);
  registerHook('subscriptions.tokens.authorize', async () => {
    if (rejectCredit)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Synthetic wallet unavailable',
      });
  });
});
afterAll(async () => {
  clearHooks();
  await db.$client.end({ timeout: 5 });
});
async function fixture() {
  const organizationId = crypto.randomUUID(),
    userId = crypto.randomUUID();
  await db.insert(organization).values({
    id: organizationId,
    name: 'Synthetic pack buyer',
    slug: organizationId,
    createdAt: new Date(),
  });
  return { organizationId, userId, providerId: 'stripe' };
}
type Buyer = Awaited<ReturnType<typeof fixture>>;
async function reserve(buyer: Buyer) {
  let checkoutId = '';
  await createTokenPackCheckout({ ...buyer, pack }, async (id) => {
    checkoutId = id;
    return {
      url: 'http://127.0.0.1:49999/checkout/' + id,
      providerId: buyer.providerId,
    };
  });
  expect(checkoutId).not.toBe('');
  return checkoutId;
}
function event(
  buyer: Buyer,
  checkoutId?: string,
  type: 'payment.completed' | 'payment.refunded' = 'payment.completed',
  reference = crypto.randomUUID()
): WebhookEvent {
  return {
    type,
    organizationId: buyer.organizationId,
    checkoutPaymentStatus:
      type === 'payment.completed' ? 'accepted' : 'refunded',
    paymentReceipt: {
      reference,
      amountCents: 900,
      currency: 'usd',
      paidAt: new Date(),
    },
    providerData: {
      _eventId: crypto.randomUUID(),
      metadata: {
        type: 'token_pack',
        orgId: buyer.organizationId,
        userId: buyer.userId,
        packId: pack.id,
        ...(checkoutId && { billingCheckoutId: checkoutId }),
      },
    },
  };
}
const deliver = (payment: WebhookEvent) =>
  handleTokenPackWebhookEvent({ event: payment, providerId: 'stripe' });
const rows = (buyer: Buyer) =>
  db
    .select()
    .from(receipts)
    .where(eq(receipts.organizationId, buyer.organizationId))
    .limit(10);
const state = (buyer: Buyer) => readSubscriptionCheckout(buyer.organizationId);
it('shares the unresolved reservation across packs and subscriptions before external effects', async () => {
  const buyer = await fixture();
  await reserve(buyer);
  const create = vi.fn();
  await expect(
    createTokenPackCheckout({ ...buyer, pack }, create)
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(
    createSubscriptionCheckout(
      { ...buyer, planId: 'pro', interval: 'monthly' },
      create
    )
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(create).not.toHaveBeenCalled();
  expect(await state(buyer)).toMatchObject({
    kind: 'token_pack',
    waiting: true,
    paymentStatus: 'unknown',
    allowanceCredited: false,
  });
});
it('keeps an ambiguous provider failure reserved for review', async () => {
  const buyer = await fixture();
  await expect(
    createTokenPackCheckout({ ...buyer, pack }, async () => {
      throw new TRPCError({
        code: 'TIMEOUT',
        message: 'Synthetic processor timeout',
      });
    })
  ).rejects.toThrow('Synthetic processor timeout');
  expect(await state(buyer)).toMatchObject({
    status: 'review',
    waiting: true,
    paymentStatus: 'unknown',
  });
});
it('commits one receipt and one purchased credit across simultaneous distinct delivery IDs', async () => {
  const buyer = await fixture(),
    id = await reserve(buyer),
    payment = event(buyer, id);
  const result = await Promise.all(
    Array.from({ length: 4 }, () =>
      deliver({
        ...payment,
        providerData: {
          ...payment.providerData,
          _eventId: crypto.randomUUID(),
        },
      })
    )
  );
  expect(result.filter((x) => x.credited)).toHaveLength(1);
  expect(await rows(buyer)).toHaveLength(1);
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 1000,
    planBalance: 0,
  });
  expect(await state(buyer)).toMatchObject({
    status: 'fulfilled',
    paymentStatus: 'accepted',
    allowanceCredited: true,
    waiting: false,
  });
  expect(notify).toHaveBeenCalledTimes(1);
  expect(conversion).toHaveBeenCalledTimes(1);
  expect(conversion).toHaveBeenCalledWith(
    buyer.userId,
    'token_pack:stripe:' + payment.paymentReceipt?.reference,
    900
  );
});
it('announces a discounted purchase once, also when the use of the code cannot be saved', async () => {
  const buyer = await fixture();
  const code = 'PACK' + crypto.randomUUID().slice(0, 8).toUpperCase();
  await db.insert(saasDiscountCodes).values({
    code,
    discountType: 'percentage',
    discountValue: 25,
    maxUsesPerUser: 1,
  });
  let checkoutId = '';
  await createTokenPackCheckout(
    { ...buyer, pack },
    async (id) => {
      checkoutId = id;
      return {
        url: 'http://127.0.0.1:49999/checkout/' + id,
        providerId: buyer.providerId,
      };
    },
    {
      code,
      expectedDiscount: { type: DiscountType.PERCENTAGE, value: 25 },
      priceCents: 675,
    }
  );
  const paid = event(buyer, checkoutId);
  if (paid.paymentReceipt) paid.paymentReceipt.amountCents = 675;
  const uses = async () =>
    (
      await db
        .select({ n: saasDiscountCodes.currentUses })
        .from(saasDiscountCodes)
        .where(eq(saasDiscountCodes.code, code))
    )[0]?.n;
  finalize.fail = true;
  try {
    // The failure stays visible, so the provider reports the payment again.
    await expect(deliver(paid)).rejects.toThrow('Synthetic discount failure');
  } finally {
    finalize.fail = false;
  }
  expect(conversion).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledOnce();
  expect(await uses()).toBe(0);
  await deliver(paid);
  expect(await uses()).toBe(1);
  expect(conversion).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledOnce();
  expect((await getTokenBalanceRecord(buyer.organizationId))?.balance).toBe(
    pack.tokens
  );
});

it('uses the reserved quote after the catalog pack is changed or removed', async () => {
  const buyer = await fixture(),
    id = await reserve(buyer);
  setBillingConfig({ mode: 'tokens', tokenPacks: [] });
  await deliver(event(buyer, id));
  expect(await rows(buyer)).toMatchObject([
    { tokens: 1000, amountCents: 900, currency: 'usd' },
  ]);
});
it('keeps the original receipt through catalog drift and another callback', async () => {
  const buyer = await fixture(),
    payment = event(buyer);
  await deliver(payment);
  setBillingConfig({ mode: 'tokens', tokenPacks: [] });
  expect(await deliver(payment)).toEqual({ credited: false });
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 1000,
  });
});
it('requires an exact current quote for an old untracked payment', async () => {
  const buyer = await fixture(),
    payment = event(buyer);
  setBillingConfig({
    mode: 'tokens',
    tokenPacks: [{ ...pack, priceCents: 901 }],
  });
  await expect(deliver(payment)).rejects.toThrow(
    'Legacy token-pack terms require reconciliation'
  );
  expect(await rows(buyer)).toHaveLength(0);
});
it('refuses an unknown untracked pack rather than losing paid evidence silently', async () => {
  const buyer = await fixture();
  setBillingConfig({ mode: 'tokens', tokenPacks: [] });
  await expect(deliver(event(buyer))).rejects.toThrow(
    'not found in billing config'
  );
});
it.each(['amount', 'currency', 'owner', 'organization', 'pack'] as const)(
  'rejects a verified callback with mismatched %s',
  async (field) => {
    const buyer = await fixture(),
      id = await reserve(buyer),
      payment = event(buyer, id);
    if (field === 'amount' && payment.paymentReceipt)
      payment.paymentReceipt.amountCents = 899;
    if (field === 'currency' && payment.paymentReceipt)
      payment.paymentReceipt.currency = 'eur';
    if (field === 'organization') payment.organizationId = crypto.randomUUID();
    if (field === 'owner' || field === 'pack')
      payment.providerData = {
        metadata: {
          type: 'token_pack',
          orgId: buyer.organizationId,
          userId: field === 'owner' ? crypto.randomUUID() : buyer.userId,
          packId: field === 'pack' ? 'other' : pack.id,
          billingCheckoutId: id,
        },
      };
    await expect(deliver(payment)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(await rows(buyer)).toHaveLength(0);
    expect(await state(buyer)).toMatchObject({ paymentStatus: 'unknown' });
  }
);
it('leaves accepted money visible when the atomic wallet credit fails and recovers once', async () => {
  const buyer = await fixture(),
    id = await reserve(buyer),
    payment = event(buyer, id);
  rejectCredit = true;
  await expect(deliver(payment)).rejects.toThrow(
    'Synthetic wallet unavailable'
  );
  expect(await state(buyer)).toMatchObject({
    paymentStatus: 'accepted',
    allowanceCredited: false,
    waiting: true,
  });
  expect(await rows(buyer)).toHaveLength(0);
  rejectCredit = false;
  await deliver(payment);
  await deliver(payment);
  expect(await rows(buyer)).toHaveLength(1);
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 1000,
  });
});
it('claws back only remaining purchased tokens and leaves the subscription allowance intact', async () => {
  const buyer = await fixture(),
    id = await reserve(buyer),
    payment = event(buyer, id);
  await deliver(payment);
  await deductTokens(
    buyer.organizationId,
    400,
    'usage',
    {},
    { spendOrder: 'purchased-first' }
  );
  await addTokens(
    buyer.organizationId,
    700,
    'subscription_grant',
    {},
    { bucket: 'plan' }
  );
  const reversal = {
    ...payment,
    type: 'payment.refunded' as const,
    checkoutPaymentStatus: 'refunded' as const,
  };
  await Promise.all([deliver(reversal), deliver(reversal)]);
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 0,
    planBalance: 700,
  });
  expect(await rows(buyer)).toMatchObject([{ refundedTokens: 600 }]);
  const [recovered] = await rows(buyer);
  if (!recovered?.refundLedgerId) throw Error('Missing recovered pack debit');
  const matches = () =>
    db.transaction((tx) => packLedgerMatches(tx, recovered));
  expect(await matches()).toBe(true);
  await db.execute(
    sql`UPDATE saas_token_transactions SET metadata=metadata || '{"purchasedUsed":599,"planUsed":1}'::jsonb WHERE id=${recovered.refundLedgerId}`
  );
  expect(await matches()).toBe(false);
  await db.execute(
    sql`UPDATE saas_token_transactions SET metadata=metadata || '{"purchasedUsed":600,"planUsed":0}'::jsonb WHERE id=${recovered.refundLedgerId}`
  );
  expect(await matches()).toBe(true);
  expect(refund).toHaveBeenCalledTimes(1);
  expect(refund).toHaveBeenCalledWith(
    buyer.userId,
    'token_pack:stripe:' + payment.paymentReceipt?.reference,
    900
  );
  expect(await state(buyer)).toMatchObject({
    status: 'refunded',
    paymentStatus: 'refunded',
    allowanceCredited: false,
    waiting: false,
  });
  await deliver(payment);
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 0,
    planBalance: 700,
  });
});
it('records a full refund even when the purchased balance has already been spent', async () => {
  const buyer = await fixture(),
    payment = event(buyer);
  await deliver(payment);
  await deductTokens(buyer.organizationId, 1000, 'usage');
  await addTokens(
    buyer.organizationId,
    100,
    'subscription_grant',
    {},
    { bucket: 'plan' }
  );
  await deliver({
    ...payment,
    type: 'payment.refunded',
    checkoutPaymentStatus: 'refunded',
  });
  expect(await rows(buyer)).toMatchObject([
    { refundedTokens: 0, refundLedgerId: null },
  ]);
  expect((await rows(buyer))[0]?.refundedAt).toBeInstanceOf(Date);
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 0,
    planBalance: 100,
  });
  expect(refund).toHaveBeenCalledTimes(1);
});
it('records refund-before-credit and never resurrects that payment on a late approval', async () => {
  const buyer = await fixture(),
    id = await reserve(buyer),
    payment = event(buyer, id);
  await deliver({
    ...payment,
    type: 'payment.refunded',
    checkoutPaymentStatus: 'refunded',
  });
  await deliver(payment);
  expect(await rows(buyer)).toMatchObject([
    { ledgerId: null, refundedTokens: 0 },
  ]);
  expect(await getTokenBalanceRecord(buyer.organizationId)).toBeNull();
  expect(await state(buyer)).toMatchObject({
    status: 'refunded',
    paymentStatus: 'refunded',
    allowanceCredited: false,
  });
  expect(conversion).not.toHaveBeenCalled();
});
it('rolls a failed refund debit back and allows one later recovery', async () => {
  const buyer = await fixture(),
    id = await reserve(buyer),
    payment = event(buyer, id);
  await deliver(payment);
  rejectCredit = true;
  const reversal = {
    ...payment,
    type: 'payment.refunded' as const,
    checkoutPaymentStatus: 'refunded' as const,
  };
  await expect(deliver(reversal)).rejects.toThrow(
    'Synthetic wallet unavailable'
  );
  expect((await rows(buyer))[0]?.refundedAt).toBeNull();
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 1000,
  });
  expect(await state(buyer)).toMatchObject({
    paymentStatus: 'refunded',
    status: 'review',
    waiting: true,
  });
  rejectCredit = false;
  await deliver(reversal);
  await deliver(reversal);
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 0,
  });
  expect(refund).toHaveBeenCalledTimes(1);
});
it('rejects reusing a receipt against a different account', async () => {
  const buyer = await fixture(),
    payment = event(buyer);
  await deliver(payment);
  const other = await fixture();
  await expect(
    deliver(
      event(
        other,
        undefined,
        'payment.completed',
        payment.paymentReceipt?.reference
      )
    )
  ).rejects.toThrow('receipt ownership');
  expect(await rows(other)).toHaveLength(0);
});
it('rejects a second payment identity for one reserved checkout atomically', async () => {
  const buyer = await fixture(),
    id = await reserve(buyer);
  await deliver(event(buyer, id));
  await expect(deliver(event(buyer, id))).rejects.toThrow();
  expect(await rows(buyer)).toHaveLength(1);
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 1000,
  });
});
it('uses actual signed isolated merchant evidence for approval, refund and replay', async () => {
  const buyer = await fixture(),
    processor = new LocalPaymentProvider({
      allowTokenPacks: true,
      providerId: 'stripe',
      merchantOrigin: 'http://127.0.0.1:49999',
      signingSecret: 'af'.repeat(32),
      periodEnd: (start) => new Date(start.getTime() + 86400000),
    });
  const checkout = await createTokenPackCheckout({ ...buyer, pack }, (id) =>
    processor.createCheckout({
      mode: 'payment',
      finalPriceCents: pack.priceCents,
      currency: 'usd',
      successUrl: 'http://localhost:3000/account/billing',
      cancelUrl: 'http://localhost:3000/account/billing',
      metadata: {
        type: 'token_pack',
        orgId: buyer.organizationId,
        userId: buyer.userId,
        packId: pack.id,
        billingCheckoutId: id,
      },
    })
  );
  if (!checkout.transactionId)
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Missing synthetic checkout',
    });
  await deliver(
    await processor.handleWebhook(processor.webhook(checkout.transactionId))
  );
  await deliver(
    await processor.handleWebhook(
      processor.webhook(checkout.transactionId, crypto.randomUUID(), 'refunded')
    )
  );
  const late = await processor.handleWebhook(
    processor.webhook(checkout.transactionId)
  );
  expect(late.type).toBe('payment.refunded');
  await deliver(late);
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 0,
  });
  expect(await rows(buyer)).toHaveLength(1);
});
it('releases only a verified failed checkout and permits an explicit new attempt', async () => {
  const buyer = await fixture(),
    id = await reserve(buyer),
    payment = event(buyer, id);
  await deliver({
    ...payment,
    type: 'payment.failed',
    checkoutPaymentStatus: 'failed',
    paymentReceipt: undefined,
  });
  expect(await state(buyer)).toMatchObject({
    status: 'failed',
    paymentStatus: 'failed',
    waiting: false,
  });
  await reserve(buyer);
});
it('exports only actor receipts and scrubs attribution under the durable erasure fence', async () => {
  const buyer = await fixture(),
    other = await fixture(),
    id = await reserve(buyer);
  const payment = event(buyer, id);
  await deliver(payment);
  await deliver(event(other));
  const portable = await exportTokenPackPayments(buyer.userId);
  expect(portable).toHaveLength(1);
  expect(portable[0]).toMatchObject({
    organizationId: buyer.organizationId,
    tokens: 1000,
  });
  expect(JSON.stringify(portable)).not.toContain('49999');
  await expect(eraseSubscriptionCheckoutIdentity(buyer.userId)).rejects.toThrow(
    'erasure has not started'
  );
  await blockUserWrites(db, buyer.userId);
  await eraseSubscriptionCheckoutIdentity(buyer.userId);
  expect(await exportTokenPackPayments(buyer.userId)).toEqual([]);
  expect(await rows(buyer)).toMatchObject([{ userId: null, tokens: 1000 }]);
  await expect(deliver(payment)).rejects.toThrow();
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 1000,
  });
});
it('enforces valid subscription and pack snapshots in PostgreSQL', async () => {
  const buyer = await fixture();
  await expect(
    db.insert(checkouts).values({
      ...buyer,
      id: crypto.randomUUID(),
      kind: 'subscription',
      status: 'creating',
      planId: null,
      interval: null,
      expectedAllowance: 0,
    })
  ).rejects.toThrow();
  await expect(
    db.insert(checkouts).values({
      ...buyer,
      id: crypto.randomUUID(),
      kind: 'token_pack',
      status: 'creating',
      planId: null,
      interval: null,
      packId: 'small',
      amountCents: null,
      currency: null,
      expectedAllowance: 1000,
    })
  ).rejects.toThrow();
  const ledger = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(saasTokenTransactions)
    .where(eq(saasTokenTransactions.organizationId, buyer.organizationId))
    .limit(1);
  expect(ledger[0]?.count).toBe(0);
});

it('rolls back wallet changes if saving the durable receipt fails, for both credit and refund', async () => {
  const buyer = await fixture(),
    id = await reserve(buyer),
    payment = event(buyer, id),
    reversal = {
      ...payment,
      type: 'payment.refunded' as const,
      checkoutPaymentStatus: 'refunded' as const,
    };
  async function failStorage() {
    await db.execute(
      sql.raw(
        "CREATE FUNCTION token_pack_receipt_storage_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic receipt storage unavailable'; END $$"
      )
    );
    await db.execute(
      sql.raw(
        'CREATE TRIGGER token_pack_receipt_storage_failure BEFORE INSERT OR UPDATE ON saas_token_pack_receipts FOR EACH ROW EXECUTE FUNCTION token_pack_receipt_storage_failure()'
      )
    );
  }
  async function restoreStorage() {
    await db.execute(
      sql.raw(
        'DROP TRIGGER token_pack_receipt_storage_failure ON saas_token_pack_receipts'
      )
    );
    await db.execute(
      sql.raw('DROP FUNCTION token_pack_receipt_storage_failure()')
    );
  }
  await failStorage();
  try {
    await expect(deliver(payment)).rejects.toThrow();
    expect(await rows(buyer)).toHaveLength(0);
    expect(await getTokenBalanceRecord(buyer.organizationId)).toBeNull();
    expect(conversion).not.toHaveBeenCalled();
  } finally {
    await restoreStorage();
  }
  await deliver(payment);
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 1000,
  });
  await failStorage();
  try {
    await expect(deliver(reversal)).rejects.toThrow();
    expect((await rows(buyer))[0]?.refundedAt).toBeNull();
    expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
      balance: 1000,
    });
    expect(refund).not.toHaveBeenCalled();
    await deliver(payment);
    expect(await state(buyer)).toMatchObject({
      status: 'review',
      paymentStatus: 'refunded',
      waiting: true,
    });
  } finally {
    await restoreStorage();
  }
  await deliver(reversal);
  await deliver(reversal);
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 0,
  });
  expect(await state(buyer)).toMatchObject({
    status: 'refunded',
    waiting: false,
  });
  expect(refund).toHaveBeenCalledTimes(1);
});
it('concurrent refund and approval leave one refunded receipt and no spendable pack credit', async () => {
  const buyer = await fixture(),
    id = await reserve(buyer),
    payment = event(buyer, id),
    reversal = {
      ...payment,
      type: 'payment.refunded' as const,
      checkoutPaymentStatus: 'refunded' as const,
    };
  await Promise.all([deliver(payment), deliver(reversal)]);
  await deliver(payment);
  await deliver(reversal);
  expect(await rows(buyer)).toHaveLength(1);
  expect((await rows(buyer))[0]?.refundedAt).toBeInstanceOf(Date);
  expect(
    (await getTokenBalanceRecord(buyer.organizationId))?.balance ?? 0
  ).toBe(0);
  expect(await state(buyer)).toMatchObject({
    status: 'refunded',
    paymentStatus: 'refunded',
    waiting: false,
  });
});

it('rechecks the original pack buyer, browser session, provider and charge guard before releasing the merchant URL', async () => {
  const buyer = await fixture(),
    other = crypto.randomUUID();
  const id = await reserve(buyer);
  const original = getSubscriptionsDeps();
  const provider = new LocalPaymentProvider({
    allowTokenPacks: true,
    providerId: 'stripe',
    merchantOrigin: 'http://127.0.0.1:49999',
    signingSecret: 'af'.repeat(32),
    periodEnd: (start) => new Date(start.getTime() + 86400000),
  });
  let enabled = true;
  setSubscriptionsDeps({
    ...original,
    isBillingEnabled: () => enabled,
    getEnabledProviders: () => [provider.config],
  });
  const account = (uid: string) => ({
    db,
    headers: new Headers(),
    activeOrganizationId: buyer.organizationId,
    session: { user: { id: uid }, session: { id: crypto.randomUUID() } },
  });
  const owner = account(buyer.userId),
    admin = account(other);
  try {
    for (const ctx of [owner, admin]) {
      const uid = ctx.session.user.id;
      await db.insert(user).values({
        id: uid,
        name: 'Synthetic',
        email: uid + '@example.invalid',
      });
      await db.insert(member).values({
        id: crypto.randomUUID(),
        userId: uid,
        role: ctx === owner ? 'owner' : 'admin',
        organizationId: buyer.organizationId,
      });
      await db.insert(session).values({
        id: ctx.session.session.id,
        userId: uid,
        token: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 3600000),
      });
    }
    const state = await readSubscriptionCheckout(
      buyer.organizationId,
      buyer.userId
    );
    expect(state).toMatchObject({ canResume: true, checkoutUrl: null });
    expect(
      (await readSubscriptionCheckout(buyer.organizationId, other))?.canResume
    ).toBe(false);
    const attempt = () => resumeCheckout(owner, id);
    expect(await attempt()).toEqual({
      url: 'http://127.0.0.1:49999/checkout/' + id,
    });
    await db
      .update(session)
      .set({ activeOrganizationId: crypto.randomUUID() })
      .where(eq(session.id, owner.session.session.id));
    await expect(attempt()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await db
      .update(session)
      .set({ activeOrganizationId: buyer.organizationId })
      .where(eq(session.id, owner.session.session.id));
    expect((await attempt()).url).toContain(id);
    await expect(resumeCheckout(admin, id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      resumeCheckout(account(buyer.userId), id)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      resumeCheckout(
        { ...owner, headers: new Headers({ 'x-api-key': 'test' }) },
        id
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    enabled = false;
    await expect(attempt()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    enabled = true;
    let held = true;
    registerHook(
      'subscriptions.checkout.authorize',
      async (org, operation, scope) => {
        expect(scope?.tx).toBeDefined();
        if (held) throw new TRPCError({ code: 'PRECONDITION_FAILED' });
      }
    );
    await expect(attempt()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    held = false;
    expect((await attempt()).url).toContain(id);
    await deliver(event(buyer, id));
    await expect(attempt()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await rows(buyer)).toHaveLength(1);
  } finally {
    setSubscriptionsDeps(original);
  }
});
it('does not send a customer back for payment if a verified pack callback wins the create race', async () => {
  const buyer = await fixture();
  const result = await createTokenPackCheckout(
    { ...buyer, pack },
    async (id) => {
      await deliver(event(buyer, id));
      return {
        providerId: buyer.providerId,
        url: 'https://example.test/paid',
        transactionId: 'session-' + id,
      };
    }
  );
  expect(result.url).toBe('/account/billing');
  const [row] = await db
    .select()
    .from(checkouts)
    .where(eq(checkouts.id, result.checkoutId))
    .limit(1);
  expect(row).toMatchObject({
    status: 'fulfilled',
    paymentStatus: 'accepted',
    checkoutUrl: null,
    providerReference: 'session-' + result.checkoutId,
  });
  expect(await rows(buyer)).toHaveLength(1);
});
it.each([
  'https:example.test/pay',
  'https:///example.test/pay',
  'http://example.test/pay',
  'https://user:pass@example.test/pay',
  'javascript:alert(1)',
])('holds an unsafe hosted destination without returning it', async (url) => {
  const buyer = await fixture();
  await expect(
    createTokenPackCheckout({ ...buyer, pack }, async () => ({
      providerId: buyer.providerId,
      url,
    }))
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(await state(buyer)).toMatchObject({
    status: 'review',
    checkoutUrl: null,
    canResume: false,
  });
});

it('retains the payment and session through a failed credit, refusing foreign refunds, substitutions and untracked replay', async () => {
  const buyer = await fixture(),
    id = await reserve(buyer);
  const payment = {
    ...event(buyer, id),
    providerCheckoutReference: 'cs_' + id,
  };
  rejectCredit = true;
  await expect(deliver(payment)).rejects.toThrow(
    'Synthetic wallet unavailable'
  );
  rejectCredit = false;
  const charge = payment.paymentReceipt?.reference;
  if (!charge) throw Error('Missing fixture receipt');
  await expect(
    deliver(event(buyer, undefined, 'payment.completed', charge))
  ).rejects.toThrow('receipt ownership');
  await expect(deliver(event(buyer, id, 'payment.refunded'))).rejects.toThrow(
    'another token-pack payment'
  );
  await expect(
    deliver({ ...payment, providerCheckoutReference: 'other' })
  ).rejects.toThrow('processor reference');
  expect(await state(buyer)).toMatchObject({
    paymentStatus: 'accepted',
    allowanceCredited: false,
  });
  await deliver(payment);
  await expect(deliver(event(buyer, id, 'payment.refunded'))).rejects.toThrow(
    'another token-pack payment'
  );
  expect(await state(buyer)).toMatchObject({
    paymentStatus: 'accepted',
    status: 'fulfilled',
    allowanceCredited: true,
  });
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 1000,
  });
  expect(await rows(buyer)).toHaveLength(1);
});
it('recovers the session when the verified callback wins and the provider response is lost', async () => {
  const buyer = await fixture();
  let id = '';
  await expect(
    createTokenPackCheckout({ ...buyer, pack }, async (checkoutId) => {
      id = checkoutId;
      await deliver({
        ...event(buyer, id),
        providerCheckoutReference: 'cs_' + id,
      });
      throw Error('synthetic disconnected browser');
    })
  ).rejects.toThrow('synthetic disconnected browser');
  const [row] = await db
    .select()
    .from(checkouts)
    .where(eq(checkouts.id, id))
    .limit(1);
  expect(row).toMatchObject({
    providerReference: 'cs_' + id,
    status: 'fulfilled',
    paymentStatus: 'accepted',
    allowanceCredited: true,
  });
  const second = await reserve(buyer);
  await expect(
    deliver({ ...event(buyer, second), providerCheckoutReference: 'cs_' + id })
  ).rejects.toThrow('processor reference');
  expect(await state(buyer)).toMatchObject({ paymentStatus: 'unknown' });
  expect(await rows(buyer)).toHaveLength(1);
});

it.each(['accepted', 'refunded'] as const)(
  'holds historical %s with no matching receipt or observation',
  async (paymentStatus) => {
    const buyer = await fixture(),
      id = await reserve(buyer);
    await db
      .update(checkouts)
      .set({ paymentStatus, status: 'review' })
      .where(eq(checkouts.id, id));
    await expect(deliver(event(buyer, id))).rejects.toThrow(
      'identity is missing'
    );
    await expect(deliver(event(buyer, id, 'payment.refunded'))).rejects.toThrow(
      'identity is missing'
    );
    expect(await state(buyer)).toMatchObject({
      paymentStatus,
      status: 'review',
    });
    expect(await rows(buyer)).toHaveLength(0);
  }
);
it('serializes competing charge IDs before credit and retains the winning receipt', async () => {
  const buyer = await fixture(),
    id = await reserve(buyer);
  const outcomes = await Promise.allSettled([
    deliver(event(buyer, id)),
    deliver(event(buyer, id)),
  ]);
  expect(outcomes.filter((item) => item.status === 'fulfilled')).toHaveLength(
    1
  );
  expect(await rows(buyer)).toHaveLength(1);
  expect(await getTokenBalanceRecord(buyer.organizationId)).toMatchObject({
    balance: 1000,
  });
});

it.each(['subscription', 'pack'] as const)(
  'rejects a revoked checkout session in the reservation transaction for %s',
  async (kind) => {
    const actor = await fixture();
    const browserSessionId = crypto.randomUUID();
    const send = vi.fn(async () => ({
      url: 'http://127.0.0.1:49999/checkout/',
      providerId: 'stripe',
    }));
    const attempt =
      kind === 'pack'
        ? createTokenPackCheckout({ ...actor, pack, browserSessionId }, send)
        : createSubscriptionCheckout(
            { ...actor, planId: 'pro', interval: 'monthly', browserSessionId },
            send
          );
    await expect(attempt).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(send).not.toHaveBeenCalled();
    expect(
      await readSubscriptionCheckout(actor.organizationId, actor.userId)
    ).toBeNull();
  }
);

it('withdraws local access only for current exclusive owners on a runtime erasure and retries safely past 100 memberships', async () => {
  const subject = crypto.randomUUID(),
    peer = crypto.randomUUID();
  await db.insert(user).values(
    [subject, peer].map((id) => ({
      id,
      name: 'Synthetic',
      email: id + '@example.invalid',
      banned: true,
    }))
  );
  const orgs = Array.from({ length: 105 }, () => crypto.randomUUID());
  const shared = crypto.randomUUID(),
    demoted = crypto.randomUUID(),
    duplicate = crypto.randomUUID();
  const ids = [...orgs, shared, demoted, duplicate];
  await db
    .insert(organization)
    .values(ids.map((id) => ({ id, slug: id, name: 'Synthetic' })));
  await db.insert(member).values([
    ...ids.map((organizationId) => ({
      id: crypto.randomUUID(),
      organizationId,
      userId: subject,
      role: organizationId === demoted ? 'member' : 'owner',
    })),
    {
      id: crypto.randomUUID(),
      organizationId: shared,
      userId: peer,
      role: 'member',
    },
    {
      id: crypto.randomUUID(),
      organizationId: duplicate,
      userId: subject,
      role: 'owner',
    },
  ]);
  const live = [
    SubscriptionStatus.ACTIVE,
    SubscriptionStatus.TRIALING,
    SubscriptionStatus.PAST_DUE,
  ];
  await db.insert(saasSubscriptions).values(
    ids.map((id, i) => ({
      id,
      organizationId: id,
      providerCustomerId: id,
      providerSubscriptionId: id,
      currentPeriodEnd: new Date(Date.now() + 86400000),
      cancelAtPeriodEnd: true,
      status: live[i % 3],
    }))
  );
  registerSubscriptionCheckoutPrivacy();
  registerSubscriptionCheckoutPrivacy();
  const read = () =>
    db
      .select({
        id: saasSubscriptions.id,
        status: saasSubscriptions.status,
        scheduled: saasSubscriptions.cancelAtPeriodEnd,
        provider: saasSubscriptions.providerSubscriptionId,
        updated: saasSubscriptions.updatedAt,
      })
      .from(saasSubscriptions)
      .where(inArray(saasSubscriptions.id, ids))
      .orderBy(saasSubscriptions.id)
      .limit(ids.length);
  const original = await read();
  await runHook('user.beforeDelete', subject);
  expect(await read()).toEqual(original);
  await blockUserWrites(db, subject, {
    mode: 'full',
    mayResume: false,
    authorize: async () => {},
  });
  await runGuard('user.anonymize.prepare', subject);
  const after = await read();
  expect(
    after.filter(
      (r) =>
        orgs.includes(r.id) &&
        r.status === SubscriptionStatus.CANCELED &&
        !r.scheduled &&
        r.provider === r.id
    )
  ).toHaveLength(orgs.length);
  expect(after.filter((r) => !orgs.includes(r.id))).toEqual(
    original.filter((r) => !orgs.includes(r.id))
  );
  await runGuard('user.anonymize.prepare', subject);
  expect(await read()).toEqual(after);
});
it('does not convert an ordinary migration fence into a billing cancellation', async () => {
  const buyer = await fixture();
  await db.insert(user).values({
    id: buyer.userId,
    name: 'Synthetic',
    email: buyer.userId + '@example.invalid',
    banned: true,
  });
  await db.insert(member).values({
    id: crypto.randomUUID(),
    userId: buyer.userId,
    organizationId: buyer.organizationId,
    role: 'owner',
  });
  await db.insert(saasSubscriptions).values({
    organizationId: buyer.organizationId,
    providerCustomerId: buyer.organizationId,
    status: SubscriptionStatus.ACTIVE,
  });
  registerSubscriptionCheckoutPrivacy();
  await expect(
    runGuard('user.anonymize.prepare', buyer.userId)
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await blockUserWrites(db, buyer.userId);
  await runGuard('user.anonymize.prepare', buyer.userId);
  expect(
    await db
      .select({ status: saasSubscriptions.status })
      .from(saasSubscriptions)
      .where(eq(saasSubscriptions.organizationId, buyer.organizationId))
      .limit(2)
  ).toEqual([{ status: SubscriptionStatus.ACTIVE }]);
});

it('rechecks exclusive ownership after a concurrent demotion before withdrawing subscription access', async () => {
  const buyer = await fixture(),
    membership = crypto.randomUUID();
  await db.insert(user).values({
    id: buyer.userId,
    name: 'Synthetic',
    email: buyer.userId + '@example.invalid',
    banned: true,
  });
  await db.insert(member).values({
    id: membership,
    userId: buyer.userId,
    organizationId: buyer.organizationId,
    role: 'owner',
  });
  await db.insert(saasSubscriptions).values({
    organizationId: buyer.organizationId,
    providerCustomerId: buyer.organizationId,
    status: SubscriptionStatus.ACTIVE,
  });
  registerSubscriptionCheckoutPrivacy();
  await blockUserWrites(db, buyer.userId, {
    mode: 'pseudonymize',
    mayResume: false,
    authorize: async () => {},
  });
  let cleanup: Promise<void> | undefined;
  try {
    await db.transaction(async (tx) => {
      await tx
        .select({ id: organization.id })
        .from(organization)
        .where(eq(organization.id, buyer.organizationId))
        .limit(1)
        .for('update');
      await tx
        .update(member)
        .set({ role: 'member' })
        .where(eq(member.id, membership));
      cleanup = runGuard('user.anonymize.prepare', buyer.userId);
      await vi.waitFor(
        async () => {
          const [row] = await tx.execute<{ waiting: boolean }>(
            sql`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) waiting`
          );
          expect(row?.waiting).toBe(true);
        },
        { timeout: 4000, interval: 25 }
      );
    });
  } finally {
    await cleanup;
  }
  expect(
    await db
      .select({ status: saasSubscriptions.status })
      .from(saasSubscriptions)
      .where(eq(saasSubscriptions.organizationId, buyer.organizationId))
      .limit(2)
  ).toEqual([{ status: SubscriptionStatus.ACTIVE }]);
});
