import { getPaymentsDeps } from '../deps';
import { billingProfiles } from '../schema/billing-profile';
import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';

import {
  withUserErasureWrite,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { registerHook } from '@/core/lib/module/module-hooks';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';

function unavailable(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Personal billing ownership needs review.',
  });
}

/** Lock the parent against new FK references before proving the sole membership. */
export async function personalOwner(
  tx: DrizzleDBOrTx,
  organizationId: string,
  userId: string
) {
  const [workspace] = await tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1)
    .for('update');
  const owners = await tx
    .select({
      memberId: member.id,
      id: member.userId,
      role: member.role,
      name: user.name,
      registrationId: user.registrationId,
      origin: user.identityOrigin,
      anonymous: user.isAnonymous,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, organizationId))
    .limit(2)
    .for('share');
  const owner = owners[0];
  if (
    !workspace ||
    owners.length !== 1 ||
    owner?.id !== userId ||
    owner.role !== 'owner' ||
    !owner.origin ||
    owner.anonymous !== false ||
    !owner.registrationId
  )
    throw new TRPCError({ code: 'FORBIDDEN' });
  return {
    memberId: owner.memberId,
    registrationId: owner.registrationId,
    name: owner.name,
  };
}

// Never adopt an existing profile, even if a replay sees just one owner again.
export async function insertPersonalProfile(
  tx: DrizzleDBOrTx,
  scope: {
    organizationId: string;
    userId: string;
    registrationId: string;
    memberId: string;
    legalName: string;
  }
) {
  const { organizationId, userId, registrationId, memberId, legalName } = scope;
  const [created] = await tx
    .insert(billingProfiles)
    .values({ organizationId, legalName })
    .onConflictDoNothing({ target: billingProfiles.organizationId })
    .returning({ id: billingProfiles.id });
  if (!created) return;
  await tx.execute(sql`INSERT INTO public.saas_personal_billing_profiles
    (organization_id, profile_id, user_id, registration_id, member_id)
    VALUES (${organizationId},${created.id},${userId},${registrationId}::uuid,${memberId})`);
}

async function currentProfile(tx: DrizzleDBOrTx, userId: string) {
  const [candidate] = await tx.execute<{
    organization_id: string;
  }>(sql`SELECT organization_id
    FROM public.saas_personal_billing_profiles WHERE user_id=${userId} LIMIT 1`);
  if (!candidate) return null;
  const organizationId = candidate.organization_id;
  const owner = await personalOwner(tx, organizationId, userId);
  const [profile] = await tx
    .select({
      id: billingProfiles.id,
      organizationId: billingProfiles.organizationId,
      legalName: billingProfiles.legalName,
      invoiceEmail: billingProfiles.invoiceEmail,
      phone: billingProfiles.phone,
      address1: billingProfiles.address1,
      address2: billingProfiles.address2,
      city: billingProfiles.city,
      state: billingProfiles.state,
      postalCode: billingProfiles.postalCode,
      country: billingProfiles.country,
      defaultCurrency: billingProfiles.defaultCurrency,
      createdAt: billingProfiles.createdAt,
      updatedAt: billingProfiles.updatedAt,
    })
    .from(billingProfiles)
    .where(
      and(
        eq(billingProfiles.organizationId, organizationId),
        sql`${billingProfiles.companyRegistrationId} IS NULL AND ${billingProfiles.vatId} IS NULL AND NOT ${billingProfiles.taxExempt}`
      )
    )
    .limit(1)
    .for('update');
  if (!profile) unavailable();
  const [proof] =
    await tx.execute(sql`SELECT 1 FROM public.saas_personal_billing_profiles
    WHERE user_id=${userId} AND organization_id=${organizationId} AND profile_id=${profile.id}
    AND registration_id=${owner.registrationId}::uuid AND member_id=${owner.memberId} LIMIT 1 FOR UPDATE`);
  if (!proof) unavailable();
  return profile;
}

export function registerPersonalBillingPrivacy(db: DrizzleDB) {
  const download = registerHook(
    'user.export',
    async (userId, bundle) => {
      bundle.personalBillingProfile = await withUserWrite(
        db,
        userId,
        async (tx) => {
          const profile = await currentProfile(tx, userId);
          if (!profile) return null;
          await getPaymentsDeps().authorizeBillingProfile?.(tx, {
            userId,
            organizationId: profile.organizationId,
          });
          const { id: _id, ...fields } = profile;
          return fields;
        }
      );
    },
    { id: 'core-payments.personal-billing-export' }
  );
  const erase = registerHook(
    'user.anonymize',
    async (userId) => {
      await withUserErasureWrite(db, userId, async (tx) => {
        const profile = await currentProfile(tx, userId);
        if (!profile) return;
        // Only remove editable contact defaults. Financial records have their own retention rules.
        const [removed] = await tx
          .delete(billingProfiles)
          .where(
            and(
              eq(billingProfiles.id, profile.id),
              eq(billingProfiles.organizationId, profile.organizationId)
            )
          )
          .returning({ id: billingProfiles.id });
        if (!removed) unavailable();
      });
    },
    { id: 'core-payments.personal-billing-erase' }
  );
  return () => {
    download();
    erase();
  };
}
