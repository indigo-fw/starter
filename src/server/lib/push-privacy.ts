import { asc, eq } from 'drizzle-orm';

import { withUserErasureWrite } from '@/core/lib/analytics/user-write-fence';
import { registerHook } from '@/core/lib/module/module-hooks';
import type { DrizzleDB } from '@/server/db';
import { saasPushSubscriptions as devices } from '@/server/db/schema/push-subscriptions';

export async function exportDevices(db: DrizzleDB, uid: string) {
  const registrations: { createdAt: Date; updatedAt: Date }[] = [];
  const pageSize = 100;
  for (let offset = 0; ; offset += pageSize) {
    const rows = await db
      .select({ createdAt: devices.createdAt, updatedAt: devices.updatedAt })
      .from(devices)
      .where(eq(devices.userId, uid))
      .orderBy(asc(devices.id))
      .offset(offset)
      .limit(pageSize);
    registrations.push(...rows);
    if (rows.length < pageSize) return registrations;
  }
}
export async function eraseDevices(db: DrizzleDB, uid: string) {
  await withUserErasureWrite(db, uid, async (tx) => {
    await tx.delete(devices).where(eq(devices.userId, uid));
  });
}
export function registerDevicePrivacy(db: DrizzleDB) {
  registerHook(
    'user.export',
    async (uid, bundle) => {
      bundle.pushDevices = await exportDevices(db, uid);
    },
    { id: 'devices.export' }
  );
  registerHook('user.anonymize', (uid) => eraseDevices(db, uid), {
    id: 'devices.erase',
  });
}
