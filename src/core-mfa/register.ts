import { securityPath } from './components/navigation';
import { pruneMfa } from './lib/maintenance';
import { access, allowAutomation, handoffAccess } from './lib/service';
import { sql } from 'drizzle-orm';

import { withUserErasureWrite } from '@/core/lib/analytics/user-write-fence';
import { registerSessionPolicy } from '@/core/lib/auth/session-policy';
import { registerMaintenanceTask } from '@/core/lib/infra/maintenance';
import { registerHook } from '@/core/lib/module/module-hooks';
import { type DrizzleDB, db } from '@/server/db';

export function registerMfa(database: DrizzleDB) {
  registerSessionPolicy({
    async handoff(userId, sessionId, returnPath) {
      const result = await handoffAccess(database, { userId, sessionId });
      return result === 'challenge'
        ? { challenge: securityPath(returnPath) }
        : result;
    },
    automation: (userId, tx) => allowAutomation(tx ?? database, userId),
    // Device trust never supplies a sensitive grant. No key or browser proof is needed here.
    recent: async (userId, sessionId, tx) =>
      Boolean(
        await access(
          tx ?? database,
          { userId, sessionId, key: '', issuer: '', origin: '' },
          true
        )
      ),
  });
  registerHook(
    'user.export',
    async (userId, bundle) => {
      // Project only user-visible metadata. No credential identifiers, proofs,
      // import review flags, grant details, device hashes or challenge values.
      const [security] = await database.execute(sql`
        SELECT EXISTS(SELECT 1 FROM indigo_mfa_factor WHERE user_id=${userId} AND secret IS NOT NULL) AS enrolled,
          (SELECT count(*)::int FROM indigo_mfa_device WHERE user_id=${userId} AND expires_at>statement_timestamp()) AS "rememberedBrowsers",
          ARRAY(SELECT jsonb_build_object('label',label,'site',rp,'createdAt',created_at)
            FROM indigo_mfa_passkey WHERE user_id=${userId} ORDER BY created_at,id LIMIT 10) AS passkeys,
          ARRAY(SELECT jsonb_build_object('dayUtc',day,'action',action,'count',total)
            FROM (SELECT (occurred_at AT TIME ZONE 'UTC')::date AS day,action,count(*) AS total
              FROM indigo_mfa_event WHERE user_id=${userId}
                AND occurred_at BETWEEN statement_timestamp()-interval '180 days' AND statement_timestamp()
                AND action IN ('remember','enroll','verify','recover','rotate','forget','disable','addKey','removeKey','confirmKey')
              GROUP BY 1,2) AS daily ORDER BY day DESC,action LIMIT 1810) AS "dailyActivity"
      `);
      if (!security) throw new Error('Missing account security export');
      bundle.accountSecurity = security;
    },
    { id: 'core-mfa:export' }
  );
  registerHook(
    'user.anonymize',
    async (userId) => {
      await withUserErasureWrite(database, userId, async (tx) => {
        await tx.execute(sql`SELECT public.indigo_mfa_revoke(${userId})`);
        await tx.execute(
          sql`DELETE FROM indigo_mfa_event WHERE user_id=${userId}`
        );
        await tx.execute(
          sql`DELETE FROM indigo_mfa_factor WHERE user_id=${userId}`
        );
        await tx.execute(
          sql`DELETE FROM indigo_mfa_import WHERE user_id=${userId}`
        );
      });
    },
    { id: 'core-mfa:erase' }
  );
}
registerMfa(db);
// Module initialization runs once. Auth handlers may refresh the policy repeatedly.
registerMaintenanceTask('cleanupExpiredAccountSecurity', async () => {
  await pruneMfa(db);
});
