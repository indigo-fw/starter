import { billingProfiles } from '../schema/billing-profile';
import {
  insertPersonalProfile,
  personalOwner,
  registerPersonalBillingPrivacy,
} from './billing-profile-privacy';
import { TRPCError } from '@trpc/server';

import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import { readUserLifecycle } from '@/core/lib/auth/user-lifecycle';
import { createLogger, markLogged } from '@/core/lib/infra/logger';
import { registerHook } from '@/core/lib/module/module-hooks';
import { db } from '@/server/db';

const logger = createLogger('billing-profile');

/** Signup and organization routes can run in a different bundle than startup. */
export function registerBillingProfileLifecycle(): () => void {
  const privacy = registerPersonalBillingPrivacy(db);
  const guest = registerHook(
    'user.guestConverted',
    async (tx, scope) => {
      const { userId, organizationId, registrationId } = scope;
      const lifecycle = await readUserLifecycle(tx, userId);
      if (
        lifecycle.anonymous ||
        !lifecycle.registrationId ||
        lifecycle.registrationId !== registrationId
      )
        throw new TRPCError({ code: 'FORBIDDEN' });
      const owner = await personalOwner(tx, organizationId, userId);
      if (
        !owner.name.trim() ||
        owner.name.length > 255 ||
        owner.registrationId !== registrationId
      )
        throw new TRPCError({ code: 'FORBIDDEN' });
      await insertPersonalProfile(tx, {
        ...scope,
        memberId: owner.memberId,
        legalName: owner.name,
      });
    },
    { id: 'core-payments.guest-profile' }
  );
  const org = registerHook(
    'org.created',
    async (organizationId, legalName, personal) => {
      try {
        if (personal) {
          const userId = personal.personalOwnerId;
          await withUserWrite(db, userId, async (tx) => {
            const lifecycle = await readUserLifecycle(tx, userId);
            const owner = await personalOwner(tx, organizationId, userId);
            if (lifecycle.registrationId !== owner.registrationId)
              throw new TRPCError({ code: 'FORBIDDEN' });
            await insertPersonalProfile(tx, {
              organizationId,
              userId,
              registrationId: owner.registrationId,
              memberId: owner.memberId,
              legalName,
            });
          });
          return;
        }
        await db
          .insert(billingProfiles)
          .values({ organizationId, legalName })
          .onConflictDoNothing({ target: billingProfiles.organizationId });
      } catch (error) {
        logger.error('Billing profile initialization failed', {
          organizationId,
          errorType: error instanceof Error ? error.name : 'unknown',
        });
        throw markLogged(error);
      }
    },
    { id: 'core-payments.billing-profile' }
  );
  return () => {
    privacy();
    guest();
    org();
  };
}
