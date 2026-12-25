/// <reference lib="webworker" />

/**
 * Service Worker for Web Push notifications.
 * Handles incoming push events and notification clicks.
 */

/** Same-origin path only: a push must not open another site. */
function safePath(value) {
  try {
    const url = new URL(value || '/', self.location.origin);
    return url.origin === self.location.origin
      ? url.pathname + url.search + url.hash
      : '/';
  } catch {
    return '/';
  }
}

self.addEventListener('push', (event) => {
  if (!event.data) return;

  let payload;
  try {
    payload = event.data.json();
  } catch {
    payload = { title: 'New notification', body: event.data.text() };
  }

  // `tag`: a push with the same tag replaces the one already in the tray
  // (chat threads, order updates) instead of stacking up.
  const options = {
    body: payload.body || '',
    tag: payload.tag || payload.type || 'default',
    // Without this a newer message of the same chat replaces the old one silently.
    renotify: !!payload.tag,
    icon: '/icon-192.png',
    ...(payload.icon ? { icon: payload.icon } : {}),
    ...(payload.badge ? { badge: payload.badge } : {}),
    data: {
      ...(payload.data || {}),
      actionUrl: safePath(payload.actionUrl),
    },
  };

  event.waitUntil(
    self.registration.showNotification(payload.title || 'Notification', options)
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const actionUrl = safePath(event.notification.data?.actionUrl);

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      // Bring a tab forward that already shows the page, in any language. Never navigate
      // another open tab away: it may be a checkout.
      const target = new URL(actionUrl, self.location.origin).pathname;
      for (const client of clients) {
        const path = new URL(client.url).pathname.replace(/^\/[a-z]{2}(?=\/|$)/, '');
        if ((path || '/') === target && 'focus' in client) return client.focus();
      }
      return self.clients.openWindow(actionUrl);
    })
  );
});
