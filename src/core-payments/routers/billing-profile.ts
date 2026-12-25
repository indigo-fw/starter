import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { getPaymentsDeps } from '@/core-payments/deps';
import { syncStripeCustomerAddress } from '@/core-payments/lib/stripe';
import { billingProfiles } from '@/core-payments/schema/billing-profile';
import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import { readUserLifecycle } from '@/core/lib/auth/user-lifecycle';
import { createLogger } from '@/core/lib/infra/logger';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { session } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import { createTRPCRouter, protectedProcedure } from '@/server/trpc';

const logger = createLogger('billing-profile');

function denied(): never {
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'Billing profile unavailable.',
  });
}
interface ProfileContext {
  db: DrizzleDB;
  activeOrganizationId: string | null;
  session: { user: { id: string }; session: { id: string; userId: string } };
}

async function withBillingProfile<T>(
  ctx: ProfileContext,
  action: (tx: DrizzleDBOrTx, orgId: string) => Promise<T>
) {
  const {
    activeOrganizationId,
    session: {
      user: { id: userId },
      session: browser,
    },
  } = ctx;
  if (!browser?.id || browser.userId !== userId || isImpersonation(browser))
    denied();
  const deps = getPaymentsDeps();
  const orgId = await deps.resolveOrgId(activeOrganizationId, userId);
  if (activeOrganizationId !== null && orgId !== activeOrganizationId) denied();
  return withUserWrite(ctx.db, userId, async (tx) => {
    const account = await readUserLifecycle(tx, userId);
    if (account.anonymous || !account.registrationId) denied();
    const [current] = await tx
      .select({ selected: session.activeOrganizationId })
      .from(session)
      .where(
        and(
          eq(session.id, browser.id),
          eq(session.userId, userId),
          sql`${session.expiresAt} > clock_timestamp()`
        )
      )
      .limit(1)
      .for('share');
    if (!current || current.selected !== activeOrganizationId) denied();
    const [scope] = await tx
      .select({ id: organization.id })
      .from(organization)
      .where(eq(organization.id, orgId))
      .limit(1)
      .for('share');
    if (!scope) denied();
    const roles = await tx
      .select({ role: member.role })
      .from(member)
      .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
      .limit(2)
      .for('share');
    if (
      roles.length !== 1 ||
      !roles[0] ||
      !['owner', 'admin'].includes(roles[0].role)
    )
      denied();
    if (account.origin === 'imported' && !deps.authorizeBillingProfile)
      denied();
    await deps.authorizeBillingProfile?.(tx, { organizationId: orgId, userId });
    return action(tx, orgId);
  });
}

export const billingProfileRouter = createTRPCRouter({
  /** Get billing profile for the user's active organization. */
  get: protectedProcedure.query(({ ctx }) =>
    withBillingProfile(ctx, async (tx, orgId) => {
      const [profile] = await tx
        .select()
        .from(billingProfiles)
        .where(eq(billingProfiles.organizationId, orgId))
        .limit(1);
      return profile ?? null;
    })
  ),
  /** Create or update billing profile for the user's active organization. */
  upsert: protectedProcedure
    .input(
      z.strictObject({
        legalName: z.string().trim().min(1).max(255),
        companyRegistrationId: z.string().trim().max(100).optional(),
        invoiceEmail: z.string().email().max(255).optional(),
        phone: z.string().max(30).optional(),
        address1: z.string().max(255).optional(),
        address2: z.string().max(255).optional(),
        city: z.string().max(100).optional(),
        state: z.string().max(100).optional(),
        postalCode: z.string().max(20).optional(),
        country: z.string().length(2).optional(),
        defaultCurrency: z.string().length(3).default('EUR'),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const profileData = {
        legalName: input.legalName,
        companyRegistrationId: input.companyRegistrationId || null,
        invoiceEmail: input.invoiceEmail ?? null,
        phone: input.phone ?? null,
        address1: input.address1 ?? null,
        address2: input.address2 ?? null,
        city: input.city ?? null,
        state: input.state ?? null,
        postalCode: input.postalCode ?? null,
        country: input.country ?? null,
        defaultCurrency: input.defaultCurrency,
      };

      const orgId = await withBillingProfile(
        ctx,
        async (tx, organizationId) => {
          await tx
            .insert(billingProfiles)
            .values({ organizationId, ...profileData })
            .onConflictDoUpdate({
              target: billingProfiles.organizationId,
              set: { ...profileData, updatedAt: new Date() },
            });
          return organizationId;
        }
      );
      // Never make provider requests while holding customer or financial locks.
      if (
        getPaymentsDeps()
          .getEnabledProviderConfigs()
          .some((provider) => provider.id === 'stripe' && provider.enabled)
      ) {
        void syncStripeCustomerAddress(orgId, profileData).catch(() =>
          logger.warn('Failed to sync billing address to Stripe', { orgId })
        );
      }
      return { success: true };
    }),
});
