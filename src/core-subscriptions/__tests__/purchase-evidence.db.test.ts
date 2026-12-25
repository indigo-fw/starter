import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { prepareGa4Purchase } from '@/core-payments/lib/ga4-purchase';
import {
  type PurchaseEvidenceSelection,
  readCommittedPurchase,
} from '@/core-subscriptions/lib/purchase-evidence';
import {
  saasSubscriptionCheckouts as checkouts,
  saasSubscriptionPaymentGrants as grants,
  saasTokenTransactions as ledger,
  saasTokenPackReceipts as packs,
  saasSubscriptions as subscriptions,
} from '@/core-subscriptions/schema/subscriptions';
import {
  BillingCheckoutKind as Kind,
  CheckoutPaymentStatus as Payment,
  SubscriptionCheckoutStatus as Status,
} from '@/core-subscriptions/types/checkout';
import { db } from '@/server/db';
import { organization } from '@/server/db/schema/organization';

describe.skipIf(process.env.INDIGO_PURCHASE_EVIDENCE_FIXTURE !== 'true')(
  'owned native purchase evidence',
  () => {
    const orgs: string[] = [];
    const paidAt = new Date('2026-11-11T00:05:00Z');
    afterEach(async () => {
      if (orgs.length)
        await db
          .delete(organization)
          .where(inArray(organization.id, orgs.splice(0)));
    });
    afterAll(async () => {
      await db.$client.end({ timeout: 5 });
    });
    async function fixture(
      kind: PurchaseEvidenceSelection['kind'],
      tokens = 100
    ) {
      const organizationId = crypto.randomUUID(),
        paymentId = crypto.randomUUID();
      const ledgerId = tokens ? crypto.randomUUID() : null;
      const selection: PurchaseEvidenceSelection = {
        organizationId,
        paymentId,
        providerId: 'synthetic',
        kind,
      };
      await db.insert(organization).values({
        id: organizationId,
        name: 'Synthetic purchase',
        slug: organizationId,
      });
      orgs.push(organizationId);
      if (ledgerId)
        await db.insert(ledger).values({
          id: ledgerId,
          organizationId,
          amount: tokens,
          balanceAfter: tokens,
          reason: kind === 'subscription' ? 'subscription_grant' : 'purchase',
          metadata:
            kind === 'subscription'
              ? { paymentGrantId: paymentId, bucket: 'purchased' }
              : {
                  packId: 'small',
                  providerId: 'synthetic',
                  paymentReference: 'payment-' + paymentId,
                  bucket: 'purchased',
                },
        });
      let subscriptionId: string | null = null;
      if (kind === 'subscription') {
        subscriptionId = crypto.randomUUID();
        await db.insert(subscriptions).values({
          id: subscriptionId,
          organizationId,
          providerId: 'synthetic',
          providerCustomerId: 'private-customer',
          providerSubscriptionId: 'sub-' + subscriptionId,
          planId: 'pro',
          interval: 'monthly',
          status: 'canceled',
        });
        await db.insert(grants).values({
          id: paymentId,
          organizationId,
          providerId: 'synthetic',
          paymentReference: 'payment-' + paymentId,
          subscriptionId,
          planId: 'pro',
          interval: 'monthly',
          periodStart: paidAt,
          periodEnd: new Date(paidAt.getTime() + 30 * 86400000),
          amountCents: 1234,
          currency: 'eur',
          paidAt,
          tokenAmount: tokens,
          tokenBucket: 'purchased',
          ledgerId,
        });
      } else {
        await db.insert(packs).values({
          id: paymentId,
          organizationId,
          providerId: 'synthetic',
          paymentReference: 'payment-' + paymentId,
          packId: 'small',
          tokens,
          amountCents: 1234,
          currency: 'eur',
          paidAt,
          ledgerId,
        });
      }
      return { selection, ledgerId, subscriptionId };
    }
    async function read(selection: PurchaseEvidenceSelection) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`SET TRANSACTION READ ONLY`);
        return readCommittedPurchase(tx, selection);
      });
    }
    async function attachCheckout(selection: PurchaseEvidenceSelection) {
      const id = crypto.randomUUID();
      await db.insert(checkouts).values({
        id,
        organizationId: selection.organizationId,
        userId: crypto.randomUUID(),
        providerId: selection.providerId,
        kind: Kind.TOKEN_PACK,
        packId: 'small',
        amountCents: 1234,
        currency: 'eur',
        status: Status.FULFILLED,
        paymentStatus: Payment.ACCEPTED,
        expectedAllowance: 100,
        allowanceCredited: true,
      });
      await db
        .update(packs)
        .set({ checkoutId: id })
        .where(eq(packs.id, selection.paymentId));
      return id;
    }

    it.each(['subscription', 'token_pack'] as const)(
      'reads a committed %s by exact charge identity in a read-only transaction',
      async (kind) => {
        const { selection } = await fixture(kind);
        const result = await read(selection);
        expect(result).toEqual({
          kind,
          nativePaymentId: selection.paymentId,
          organizationId: selection.organizationId,
          providerId: 'synthetic',
          state: 'settled',
          receipt: {
            reference: 'payment-' + selection.paymentId,
            amountCents: 1234,
            currency: 'eur',
            paidAt,
          },
        });
        expect(await read(selection)).toEqual(result);
        expect(
          await read({ ...selection, organizationId: crypto.randomUUID() })
        ).toBeNull();
        expect(await read({ ...selection, providerId: 'other' })).toBeNull();
        expect(
          await read({
            ...selection,
            kind: kind === 'subscription' ? 'token_pack' : 'subscription',
          })
        ).toBeNull();
        expect(
          await read({ ...selection, paymentId: crypto.randomUUID() })
        ).toBeNull();
      }
    );
    it('keeps two charges under one subscription distinct and never accepts the subscription ID as a charge', async () => {
      const { selection, subscriptionId } = await fixture('subscription');
      if (!subscriptionId) throw new Error('Missing fixture');
      const paymentId = crypto.randomUUID();
      const ledgerId = crypto.randomUUID();
      await db.insert(ledger).values({
        id: ledgerId,
        organizationId: selection.organizationId,
        amount: 100,
        balanceAfter: 200,
        reason: 'subscription_grant',
        metadata: { paymentGrantId: paymentId, bucket: 'purchased' },
      });
      await db.insert(grants).values({
        id: paymentId,
        organizationId: selection.organizationId,
        providerId: selection.providerId,
        paymentReference: 'payment-' + paymentId,
        subscriptionId,
        planId: 'pro',
        interval: 'monthly',
        periodStart: new Date(paidAt.getTime() + 30 * 86400000),
        periodEnd: new Date(paidAt.getTime() + 60 * 86400000),
        amountCents: 1234,
        currency: 'eur',
        paidAt: new Date(paidAt.getTime() + 30 * 86400000),
        tokenAmount: 100,
        tokenBucket: 'purchased',
        ledgerId,
      });
      expect(
        await read({ ...selection, paymentId: subscriptionId })
      ).toBeNull();
      expect(await read(selection)).toMatchObject({
        nativePaymentId: selection.paymentId,
      });
      expect(await read({ ...selection, paymentId })).toMatchObject({
        nativePaymentId: paymentId,
      });
      expect(await read(selection)).not.toEqual(
        await read({ ...selection, paymentId })
      );
    });
    it('preserves zero-allowance payment evidence without inventing a credit', async () => {
      const { selection } = await fixture('subscription', 0);
      expect(await read(selection)).toMatchObject({
        state: 'settled',
        nativePaymentId: selection.paymentId,
      });
    });
    it('refuses a missing subscription credit and a mismatched parent provider', async () => {
      const { selection, ledgerId, subscriptionId } =
        await fixture('subscription');
      if (!ledgerId || !subscriptionId) throw new Error('Missing fixture');
      await db.delete(ledger).where(eq(ledger.id, ledgerId));
      await expect(read(selection)).rejects.toThrow(
        'ledger evidence needs reconciliation'
      );
      await db
        .update(subscriptions)
        .set({ providerId: 'other' })
        .where(eq(subscriptions.id, subscriptionId));
      await expect(read(selection)).rejects.toThrow(
        'Native purchase evidence needs reconciliation'
      );
    });
    it.each(['subscription', 'token_pack'] as const)(
      'refuses corrupted %s credit amounts and metadata',
      async (kind) => {
        const { selection, ledgerId } = await fixture(kind);
        if (!ledgerId) throw new Error('Missing fixture');
        await db
          .update(ledger)
          .set({ amount: 99 })
          .where(eq(ledger.id, ledgerId));
        await expect(read(selection)).rejects.toThrow('needs reconciliation');
        await db
          .update(ledger)
          .set({ amount: 100, metadata: { bucket: 'purchased' } })
          .where(eq(ledger.id, ledgerId));
        await expect(read(selection)).rejects.toThrow('needs reconciliation');
      }
    );
    it('validates the reserved token-pack quote and refuses unresolved checkout fulfilment', async () => {
      const { selection } = await fixture('token_pack');
      const checkoutId = await attachCheckout(selection);
      expect(await read(selection)).toMatchObject({ state: 'settled' });
      await db
        .update(checkouts)
        .set({ status: Status.REVIEW })
        .where(eq(checkouts.id, checkoutId));
      await expect(read(selection)).rejects.toThrow('needs reconciliation');
      await db
        .update(checkouts)
        .set({ status: Status.FULFILLED, amountCents: 1235 })
        .where(eq(checkouts.id, checkoutId));
      await expect(read(selection)).rejects.toThrow('needs reconciliation');
    });
    it('withholds a refund already observed on checkout before its ledger adjustment finishes', async () => {
      const { selection } = await fixture('token_pack');
      const checkoutId = await attachCheckout(selection);
      await db
        .update(checkouts)
        .set({ status: Status.REVIEW, paymentStatus: Payment.REFUNDED })
        .where(eq(checkouts.id, checkoutId));
      expect(await read(selection)).toMatchObject({ state: 'refunded' });
    });
    it('withholds refunded token-pack evidence, including refund-before-credit', async () => {
      const { selection, ledgerId } = await fixture('token_pack');
      await db
        .update(packs)
        .set({ refundedAt: paidAt, ledgerId: null })
        .where(eq(packs.id, selection.paymentId));
      if (ledgerId) await db.delete(ledger).where(eq(ledger.id, ledgerId));
      expect(await read(selection)).toMatchObject({
        state: 'refunded',
        nativePaymentId: selection.paymentId,
      });
    });
    it('prepares the native payment values without exposing private provider identities', async () => {
      const { selection, subscriptionId } = await fixture('subscription');
      const found = await read(selection);
      if (!found) throw new Error('Missing fixture');
      const scope = {
        deploymentId: crypto.randomUUID(),
        siteId: crypto.randomUUID(),
        organizationId: selection.organizationId,
        measurementId: 'G-SYNTHETIC1',
      };
      const result = prepareGa4Purchase(
        {
          payment: {
            kind: found.kind,
            nativePaymentId: found.nativePaymentId,
            state: found.state,
            receipt: found.receipt,
            scope,
            taxCents: 0,
            shippingCents: 0,
          },
          currentAnalyticsConsent: 'granted',
          attribution: {
            scope,
            nativePaymentId: found.nativePaymentId,
            analyticsConsent: 'granted',
            capturedAt: new Date('2026-11-11T00:01:00Z'),
            clientId: '123.1794355200',
            sessionId: '1794355200',
          },
        },
        new Date('2026-11-11T00:10:00Z')
      );
      expect(result.status).toBe('prepared');
      if (result.status !== 'prepared' || !subscriptionId)
        throw new Error('Missing fixture');
      expect(result.browserEvent.ecommerce.value).toBe(12.34);
      expect(JSON.stringify(result)).not.toContain(
        'payment-' + selection.paymentId
      );
      expect(JSON.stringify(result)).not.toContain(subscriptionId);
      expect(JSON.stringify(result)).not.toContain('private-customer');
    });
    it('holds an unsupported stored currency for reconciliation', async () => {
      const { selection } = await fixture('subscription');
      await db
        .update(grants)
        .set({ currency: 'jpy' })
        .where(eq(grants.id, selection.paymentId));
      await expect(read(selection)).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'Native purchase evidence needs reconciliation',
      });
    });
    it('rejects malformed selection before any receipt can be returned', async () => {
      const { selection } = await fixture('subscription');
      await expect(
        read({ ...selection, paymentId: 'not-a-uuid' })
      ).rejects.toThrow('Invalid purchase evidence selection');
    });
  }
);
