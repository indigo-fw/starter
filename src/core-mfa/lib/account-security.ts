import { accountSecurityNotice } from './account-notices';
import { mfaPlugin } from './plugin';
import { eq } from 'drizzle-orm';

import { adminRoutes, publicAuthRoutes } from '@/config/routes';
import { siteConfig } from '@/config/site';
import { enqueueEmail } from '@/core/lib/email';
import { createLogger } from '@/core/lib/infra/logger';
import { siteForHost, sitesEnabled } from '@/core/lib/site/registry';
import { getServerAppUrl } from '@/lib/app-url-runtime';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';

const log = createLogger('account-security');

/**
 * The ready setup of mfaPlugin: hosts from the site registry or the address of the application,
 * reset pages from src/config/routes.ts and a mail to the verified owner after every change.
 * Install it in `guardPlugins` of src/config/auth-options.ts. A project with other hosts or
 * notices calls mfaPlugin itself.
 */
export function accountSecurity() {
  return mfaPlugin({
    db,
    resetPaths: [publicAuthRoutes.resetPassword, adminRoutes.resetPassword],
    site(host) {
      const site = siteForHost(host);
      const origin = sitesEnabled()
        ? site?.origins.find((o) => new URL(o).host === host)
        : new URL(getServerAppUrl()).origin;
      if (
        !origin ||
        new URL(origin).host !== host ||
        (process.env.NODE_ENV === 'production' &&
          !origin.startsWith('https://'))
      )
        return null;
      return { origin, issuer: site?.name ?? siteConfig.name };
    },
    async notify(userId, event) {
      try {
        const [owner] = await db
          .select({
            lang: user.lang,
            email: user.email,
            verified: user.emailVerified,
            banned: user.banned,
          })
          .from(user)
          .where(eq(user.id, userId))
          .limit(1);
        if (!owner?.verified || owner.banned) return;
        const notice = accountSecurityNotice(owner.lang, event);
        if (!notice) return;
        await enqueueEmail({
          to: owner.email,
          accountId: userId,
          ...notice,
        });
      } catch {
        // Never lose a one-time recovery response to an unavailable mail queue.
        log.error('Could not enqueue an account security notice', {
          userId,
          event,
        });
      }
    },
  });
}
