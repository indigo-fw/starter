import type { trpc } from '@/lib/trpc/client';

type Client = ReturnType<typeof trpc.useUtils>['client'];

/**
 * Turns alerts on for this browser right from a click. Refused permission returns false.
 * Everything unusual, for example a subscription of another account in a shared browser,
 * throws, and the settings page then explains it.
 */
export async function enrolBrowser(client: Client): Promise<boolean> {
  const api = client.notifications;
  // Asked first, because browsers only show the question directly after a click.
  if ((await Notification.requestPermission()) !== 'granted') return false;
  const enrol = async () => {
    const { binding, publicKey } = await api.deviceConfig.query();
    if (!publicKey) throw new Error('Alerts are unavailable');
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    const { pushManager } = await navigator.serviceWorker.ready;
    const raw = atob(publicKey.replace(/-/g, '+').replace(/_/g, '/'));
    const subscription =
      (await pushManager.getSubscription()) ??
      (await pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: Uint8Array.from(raw, (c) => c.charCodeAt(0)),
      }));
    const { keys } = subscription.toJSON();
    if (!keys?.p256dh || !keys.auth) throw new Error('Missing browser keys');
    await api.pushSubscribe.mutate({
      endpoint: subscription.endpoint,
      p256dh: keys.p256dh,
      auth: keys.auth,
      binding,
    });
  };
  if (!navigator.locks) await enrol();
  else
    await navigator.locks.request(
      'indigo:device-notifications',
      { ifAvailable: true },
      async (lock) => {
        if (!lock) throw new Error('Device change in another tab');
        await enrol();
      }
    );
  return true;
}
