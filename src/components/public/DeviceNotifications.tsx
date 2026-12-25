'use client';

import { useEffect, useRef, useState } from 'react';

import { useSession } from '@/lib/auth-client';
import { trpc } from '@/lib/trpc/client';

type Copy = Record<
  | 'title'
  | 'hint'
  | 'enable'
  | 'disable'
  | 'denied'
  | 'failed'
  | 'retry'
  | 'busy'
  | 'off'
  | 'on',
  string
>;
type State = 'hidden' | 'denied' | 'failed' | 'busy' | 'off' | 'on';
function details(subscription: PushSubscription, binding: string) {
  const { keys } = subscription.toJSON();
  if (!keys?.p256dh || !keys.auth) throw Error('Missing browser keys');
  return {
    endpoint: subscription.endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    binding,
  };
}
function observedSubscription(subscription: PushSubscription | null) {
  if (!subscription) return null;
  const { endpoint, p256dh, auth } = details(subscription, '');
  return JSON.stringify([endpoint, p256dh, auth]);
}
function applicationKey(value: string) {
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
// The browser subscription is shared by every account and tab on this origin.
// A busy tab must not queue a stale decision behind a different choice.
async function updateBrowser(change: () => Promise<void>) {
  if (!navigator.locks) return change();
  return navigator.locks.request(
    'indigo:device-notifications',
    { ifAvailable: true },
    async (lock) => {
      if (!lock) throw Error('Device change in another tab');
      await change();
    }
  );
}

async function currentBrowser() {
  const registration = await navigator.serviceWorker.getRegistration('/');
  return registration?.pushManager.getSubscription() ?? null;
}
export function DeviceNotifications({ copy }: { copy: Copy }) {
  const { data, error, isPending } = useSession();
  if (
    error ||
    isPending ||
    !data?.user?.id ||
    !data.session?.id ||
    data.session.userId !== data.user.id
  )
    return null;
  return (
    <BrowserControl
      key={JSON.stringify([data.user.id, data.session.id])}
      copy={copy}
    />
  );
}
function BrowserControl({ copy }: { copy: Copy }) {
  const { client } = trpc.useUtils();
  const api = client.notifications;
  const [state, setState] = useState<State>('hidden');
  const [revision, setRevision] = useState(0);
  const config = useRef<{ binding: string; publicKey: string | null } | null>(
    null
  );
  const operation = useRef({ version: 0, submitting: false });
  const target = useRef<string | null>(null);
  const registrationId = useRef<string | null>(null);
  useEffect(() => {
    if (
      !('serviceWorker' in navigator) ||
      !('PushManager' in window) ||
      !('Notification' in window)
    )
      return;
    const pending = operation.current;
    const epoch = ++pending.version;
    async function load(): Promise<State> {
      const settings = await client.notifications.deviceConfig.query();
      if (!settings.available || epoch !== pending.version) return 'hidden';
      config.current = settings;
      const existing = await currentBrowser();
      if (epoch !== pending.version) return 'hidden';
      target.current = observedSubscription(existing);
      if (existing) {
        const current = await client.notifications.pushDeviceStatus.mutate(
          details(existing, settings.binding)
        );
        if (epoch !== pending.version) return 'hidden';
        if (current.subscribed) {
          if (!current.registrationId)
            throw Error('Missing device registration');
          registrationId.current = current.registrationId;
          return 'on';
        }
      }
      if (!settings.publicKey) return 'hidden';
      return Notification.permission === 'denied' ? 'denied' : 'off';
    }
    void load()
      .catch(() => 'failed' as const)
      .then((result) => {
        if (epoch === pending.version) setState(result);
      });
    return () => {
      pending.version++;
      pending.submitting = false;
      config.current = null;
      target.current = null;
      registrationId.current = null;
    };
  }, [client, revision]);
  async function toggle() {
    const settings = config.current;
    const pending = operation.current;
    if (!settings || state === 'busy' || pending.submitting) return;
    pending.submitting = true;
    const epoch = ++pending.version;
    setState('busy');
    try {
      if (state === 'on') {
        await updateBrowser(async () => {
          if (epoch !== pending.version) return;
          const existing = await currentBrowser();
          if (
            !existing ||
            observedSubscription(existing) !== target.current ||
            epoch !== pending.version
          )
            throw Error('Browser changed');
          if (!registrationId.current)
            throw Error('Missing device registration');
          await api.pushUnsubscribe.mutate({
            ...details(existing, settings.binding),
            registrationId: registrationId.current,
          });
          if (epoch !== pending.version) return;
          // A shared browser may have switched login or rotated the subscription
          // while the server removed the original device. Never unsubscribe its replacement.
          const current = await currentBrowser();
          if (epoch !== pending.version) return;
          if (current && observedSubscription(current) === target.current) {
            const check = await api.deviceConfig.query();
            if (epoch !== pending.version) return;
            if (check.binding !== settings.binding)
              throw Error('Session changed');
            const renewed = await api.pushDeviceStatus.mutate(
              details(current, settings.binding)
            );
            if (epoch !== pending.version) return;
            const verified = await currentBrowser();
            if (epoch !== pending.version) return;
            if (
              !renewed.subscribed &&
              verified &&
              observedSubscription(verified) === target.current
            )
              await verified.unsubscribe().catch(() => false);
          }
          if (epoch === pending.version) {
            setState('busy');
            setRevision((n) => n + 1);
          }
        });
        return;
      }
      if (!settings.publicKey) throw Error('Unavailable');
      const permission = await Notification.requestPermission();
      if (epoch !== pending.version) return;
      if (permission !== 'granted') {
        setState(permission === 'denied' ? 'denied' : 'off');
        return;
      }
      const publicKey = settings.publicKey;
      await updateBrowser(async () => {
        if (epoch !== pending.version) return;
        const fresh = await api.deviceConfig.query();
        if (
          !fresh.available ||
          fresh.binding !== settings.binding ||
          fresh.publicKey !== publicKey ||
          epoch !== pending.version
        )
          throw Error('Session changed');
        await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        if (epoch !== pending.version) return;
        const registration = await navigator.serviceWorker.ready;
        if (epoch !== pending.version) return;
        const existing = await registration.pushManager.getSubscription();
        if (epoch !== pending.version) return;
        if (observedSubscription(existing) !== target.current)
          throw Error('Browser changed');
        const sub =
          existing ??
          (await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: applicationKey(publicKey),
          }));
        if (epoch !== pending.version) return;
        const observed = observedSubscription(sub);
        const current = await currentBrowser();
        if (epoch !== pending.version) return;
        if (!current || observedSubscription(current) !== observed)
          throw Error('Browser changed');
        const receipt = await api.pushSubscribe.mutate(
          details(sub, settings.binding)
        );
        if (epoch !== pending.version) return;
        const saved = await currentBrowser();
        if (epoch !== pending.version) return;
        if (!saved || observedSubscription(saved) !== observed)
          throw Error('Browser changed');
        if (!receipt?.registrationId)
          throw Error('Missing device registration');
        registrationId.current = receipt.registrationId;
        target.current = observed;
        setState('on');
      });
    } catch {
      if (epoch === pending.version) setState('failed');
    } finally {
      if (epoch === pending.version) pending.submitting = false;
    }
  }
  if (state === 'hidden') return null;
  const retry = state === 'failed' || state === 'denied';
  return (
    <section className="card mb-4 space-y-2 p-4">
      <h2 className="font-semibold">{copy.title}</h2>
      <p className="text-sm">{copy.hint}</p>
      <p role="status" className="text-sm">
        {copy[state]}
      </p>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        disabled={state === 'busy'}
        onClick={() => {
          if (retry) {
            setState('busy');
            setRevision((n) => n + 1);
          } else void toggle();
        }}
      >
        {retry
          ? copy.retry
          : state === 'on'
            ? copy.disable
            : state === 'busy'
              ? copy.busy
              : copy.enable}
      </button>
    </section>
  );
}
