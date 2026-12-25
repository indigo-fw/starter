/**
 * Ends the alerts of this browser before the account signs out. The next person at a shared computer
 * must not get them, and can then switch on their own. Signing out never waits long or fails for this.
 */
export async function leaveBrowserAlerts(): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator))
    return;
  const leave = async () => {
    const registration = await navigator.serviceWorker.getRegistration('/');
    const subscription = await registration?.pushManager?.getSubscription();
    // The push service then refuses the old address, and the server drops the device.
    await subscription?.unsubscribe();
  };
  await Promise.race([
    leave().catch(() => {}),
    new Promise<void>((resolve) => setTimeout(resolve, 2000)),
  ]);
}
