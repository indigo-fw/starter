# Optional push in application and worker runtimes

2026-11-01: an actual local purchase callback persisted its notification but produced an unhandled server-only rejection. Notification delivery called sendPushToUser without awaiting it, so its try/catch did not handle the rejected promise. Push initialization also imported the Next-only environment facade from the custom Bun server.

Notification delivery now awaits optional push inside its existing failure boundary. The reusable push initializer reads only its optional VAPID settings directly, remains disabled without both keys, and does not load Next request configuration or storage in the disabled path. Configured initialization is single-flight; a failed initialization logs and permits a later retry. A stored in-app notification survives a push failure. Callers must await sendPushToUser and handle storage rejection. Existing per-device stale-subscription cleanup and delivery-error handling remain intact.

Focused tests cover disabled/no-Next-environment startup, concurrent configured initialization, explicit subject/default subject, initialization failure/retry and a rejected push promise after notification persistence. No real push credentials or delivery were enabled. Broader browser/release acceptance belongs to the consuming project checkpoint.

enrol-browser.ts turns alerts on for the present browser right from a click, for an offer on any page. The settings page keeps its own fuller control in DeviceNotifications. A thrown error means the offer should send the person there.
