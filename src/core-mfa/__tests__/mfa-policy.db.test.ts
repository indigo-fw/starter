import { pruneMfa } from '../lib/maintenance';
import '../register';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import {
  allowsAutomation,
  requireRecentSession,
} from '@/core/lib/auth/session-policy';
import { runGuard } from '@/core/lib/module/module-hooks';
import { Role } from '@/core/policy';
import { db } from '@/server/db';

it('refuses non-browser elevation and scrubs credentials, device state and events under the erasure fence', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable localhost database required');
  const id = crypto.randomUUID(),
    sid = crypto.randomUUID();
  try {
    await db.execute(
      sql`INSERT INTO "user"(id,name,email,role) VALUES(${id},'MFA',${id + '@example.invalid'},${Role.ADMIN})`
    );
    await db.execute(
      sql`INSERT INTO session(id,user_id,token,expires_at) VALUES(${sid},${id},${crypto.randomUUID()},now()+interval '1 day')`
    );
    expect(await allowsAutomation(id)).toBe(false);
    await expect(requireRecentSession(id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(requireRecentSession(id, sid)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await db.execute(
      sql`INSERT INTO indigo_mfa_factor(user_id,secret,last_step) VALUES(${id},'fixture',123)`
    );
    await db.execute(
      sql`INSERT INTO indigo_mfa_grant(user_id,session_id,purpose) VALUES(${id},${sid},'verified')`
    );
    await db.execute(
      sql`INSERT INTO indigo_mfa_event(user_id,action) VALUES(${id},'enroll')`
    );
    await db.execute(
      sql`INSERT INTO indigo_mfa_device(user_id,digest,expires_at) VALUES(${id},'fixture',now()+interval '1 day')`
    );
    await expect(requireRecentSession(id, sid)).resolves.toBeUndefined();
    await db.execute(
      sql`INSERT INTO indigo_mfa_passkey(id,user_id,rp,public_key,counter,label) VALUES('fixture-'||${id},${id},'localhost','test-credential',0,'Personal key')`
    );
    await db.execute(
      sql`INSERT INTO indigo_mfa_recovery(user_id,digest) VALUES(${id},'synthetic-recovery')`
    );
    await db.execute(
      sql`INSERT INTO indigo_mfa_event(user_id,action,occurred_at) VALUES(${id},'rotate',now()-interval '181 days'),(${id},'enroll',now()),(${id},'unexpected',now())`
    );
    const bundle: Record<string, unknown> = {};
    await runGuard('user.export', id, bundle);
    expect(bundle.accountSecurity).toEqual({
      enrolled: true,
      rememberedBrowsers: 1,
      passkeys: [
        {
          label: 'Personal key',
          site: 'localhost',
          createdAt: expect.any(String),
        },
      ],
      dailyActivity: [
        {
          dayUtc: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          action: 'enroll',
          count: 2,
        },
      ],
    });
    const empty: Record<string, unknown> = {};
    await runGuard('user.export', crypto.randomUUID(), empty);
    expect(empty.accountSecurity).toEqual({
      enrolled: false,
      rememberedBrowsers: 0,
      passkeys: [],
      dailyActivity: [],
    });
    const alternate = crypto.randomUUID();
    await db.execute(
      sql`INSERT INTO session(id,user_id,token,expires_at) VALUES(${alternate},${id},${crypto.randomUUID()},now()+interval '1 day')`
    );
    await db.execute(
      sql`INSERT INTO indigo_mfa_grant(session_id,user_id,purpose,issued_at) VALUES(${alternate},${id},'primary',now()-interval '6 minutes')`
    );
    await db.execute(
      sql`INSERT INTO indigo_mfa_device(user_id,digest,expires_at) VALUES(${id},'expired',now()-interval '1 minute')`
    );
    await db.execute(
      sql`INSERT INTO indigo_mfa_pending(user_id,purpose,session_id,origin,value,expires_at) VALUES(${id},'setup',${sid},'https://localhost','unused',now()-interval '1 minute'),(${id},'register',${sid},'https://localhost','live',now()+interval '1 minute')`
    );
    await db.execute(
      sql`INSERT INTO indigo_mfa_event(user_id,action,occurred_at) SELECT ${id},'verify',now()-interval '181 days' FROM generate_series(1,1000)`
    );
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT 1 FROM indigo_mfa_device WHERE user_id=${id} AND digest='expired' FOR UPDATE`
      );
      expect(await pruneMfa(db)).toBeGreaterThanOrEqual(1003);
      await tx.execute(
        sql`UPDATE indigo_mfa_device SET expires_at=now()+interval '1 minute' WHERE user_id=${id} AND digest='expired'`
      );
    });
    await pruneMfa(db);
    const [remaining] = await db.execute(
      sql`SELECT (SELECT count(*) FROM indigo_mfa_device WHERE user_id=${id})::int AS browsers,(SELECT count(*) FROM indigo_mfa_pending WHERE user_id=${id})::int AS pending,(SELECT count(*) FROM indigo_mfa_grant WHERE user_id=${id})::int AS grants,(SELECT count(*) FROM indigo_mfa_event WHERE user_id=${id})::int AS events,(SELECT count(*) FROM indigo_mfa_recovery WHERE user_id=${id})::int AS recovery`
    );
    expect(remaining).toEqual({
      browsers: 2,
      pending: 1,
      grants: 1,
      events: 3,
      recovery: 1,
    });
    await expect(requireRecentSession(id, sid)).resolves.toBeUndefined();
    await expect(runGuard('user.anonymize', id)).rejects.toThrow();
    await blockUserWrites(db, id);
    await runGuard('user.anonymize', id);
    const [left] = await db.execute(
      sql`SELECT (SELECT count(*) FROM indigo_mfa_factor WHERE user_id=${id})::int AS factors,(SELECT count(*) FROM indigo_mfa_event WHERE user_id=${id})::int AS events,(SELECT count(*) FROM indigo_mfa_grant WHERE user_id=${id})::int AS grants,(SELECT count(*) FROM indigo_mfa_device WHERE user_id=${id})::int AS devices`
    );
    expect(left).toEqual({ factors: 0, events: 0, grants: 0, devices: 0 });
  } finally {
    await db.execute(sql`DELETE FROM "user" WHERE id=${id}`);
  }
});
