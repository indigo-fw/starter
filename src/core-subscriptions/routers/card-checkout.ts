import { requireCheckoutBrowser, resumeCheckout } from '../lib/checkout-resume';
import { requireBillingAdmin } from '../lib/customer-billing-state';
import { getEntitlementSubscription } from '../lib/subscription-access';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import {
  cardInput,
  savedCardInput,
} from '@/core-payments/lib/inovio/card-payment';
import { getTransaction } from '@/core-payments/lib/transaction-service';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import { createTRPCRouter, protectedProcedure } from '@/server/trpc';

const browserProcedure = protectedProcedure
  .meta({ mcp: false })
  .use(({ ctx, next }) => {
    requireCheckoutBrowser(ctx);
    return next();
  });
const paymentId = z.object({ paymentId: z.uuid() });

/** Also used by the card page itself. A foreign or unknown payment looks the same. */
export async function cardPageFor(id: string) {
  const payment = await getTransaction(id);
  const provider =
    payment && (await getSubscriptionsDeps().getProvider?.(payment.providerId));
  if (!provider?.cardPage)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Payment not found' });
  return provider.cardPage;
}

async function savedCardPage() {
  const deps = getSubscriptionsDeps();
  for (const { id } of deps.getEnabledProviders?.() ?? []) {
    const page = (await deps.getProvider?.(id))?.cardPage;
    if (page) return page;
  }
}

export const cardCheckoutRouter = createTRPCRouter({
  status: browserProcedure
    .input(paymentId.strict())
    .query(async ({ ctx, input }) => {
      const page = await cardPageFor(input.paymentId);
      const { status, message } = await page.view(
        input.paymentId,
        ctx.session.user.id
      );
      return { status, message };
    }),
  prepare: browserProcedure
    .input(paymentId.extend({ savedCardId: z.uuid().optional() }).strict())
    .mutation(async ({ ctx, input }) =>
      (await cardPageFor(input.paymentId)).prepare(
        input.paymentId,
        ctx.session.user.id,
        input.savedCardId
      )
    ),
  /**
   * Takes token IDs, the expiry and the security code. The number never reaches this
   * server, and the code only passes through it, see `cardInput`.
   */
  pay: browserProcedure
    .input(paymentId.extend({ card: cardInput }).strict())
    .mutation(async ({ ctx, input }) => {
      const page = await cardPageFor(input.paymentId);
      const { checkoutId } = await page.view(
        input.paymentId,
        ctx.session.user.id
      );
      // The page can stay open for a while. Repeat every check of a new checkout before charging.
      await resumeCheckout(ctx, checkoutId);
      return page.pay(
        input.paymentId,
        { userId: ctx.session.user.id, email: ctx.session.user.email ?? '' },
        input.card
      );
    }),
  payWithSaved: browserProcedure
    .input(paymentId.extend({ card: savedCardInput }).strict())
    .mutation(async ({ ctx, input }) => {
      const page = await cardPageFor(input.paymentId);
      const { checkoutId } = await page.view(
        input.paymentId,
        ctx.session.user.id
      );
      await resumeCheckout(ctx, checkoutId);
      return page.payWithSaved(
        input.paymentId,
        { userId: ctx.session.user.id, email: ctx.session.user.email ?? '' },
        input.card
      );
    }),

  /** Empty when no provider here keeps cards of its own page. */
  saved: browserProcedure.query(async ({ ctx }) => {
    const organizationId = await requireBillingAdmin(ctx);
    const page = await savedCardPage();
    if (!page) return [];
    const membership = await getEntitlementSubscription(organizationId);
    return page.savedCards(
      { organizationId, userId: ctx.session.user.id },
      membership?.providerSubscriptionId
    );
  }),
  setDefault: browserProcedure
    .input(z.object({ id: z.uuid() }).strict())
    .mutation(async ({ ctx, input }) => {
      const organizationId = await requireBillingAdmin(ctx);
      const page = await savedCardPage();
      if (!page) throw new TRPCError({ code: 'NOT_FOUND' });
      await page.setDefaultCard(
        { organizationId, userId: ctx.session.user.id },
        input.id
      );
    }),
  remove: browserProcedure
    .input(z.object({ id: z.uuid() }).strict())
    .mutation(async ({ ctx, input }) => {
      const organizationId = await requireBillingAdmin(ctx);
      const page = await savedCardPage();
      if (!page) throw new TRPCError({ code: 'NOT_FOUND' });
      await page.removeCard(
        { organizationId, userId: ctx.session.user.id },
        input.id
      );
    }),
});
