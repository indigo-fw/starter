/** Always-on project setup, independent of optional module selection. Runs in each server bundle. */
export async function initProjectServer(): Promise<void> {
  const { registerDevicePrivacy } = await import('@/server/lib/push-privacy');
  const { db } = await import('@/server/db');
  registerDevicePrivacy(db);
}
