# Consent UI callbacks

ConsentProvider owns local browser storage and hydration-stable UI state. A local
cookie is client-controlled input; server integrations must establish their own
authenticated, current-policy consent evidence.

`onConsentChange(state, record)` runs after an explicit accept, reject or save
commits the local record. `onConsentWithdraw()` runs after explicit withdrawal
clears the record. Withdrawal reopens the question. Reconciliation with stored
cookies, server initial values, policy invalidation, mounting and effect replay
never call these callbacks. Reopening or closing settings is not a new decision.

Integrations can pass callbacks through a wrapper. Keep server/account scopes out
of the generic core provider. A failed external request cannot undo a local
withdrawal or be interpreted as a new grant; the integration owns retry and user
feedback. Do not use an effect that watches the stored state to synthesize consent.

The core storage suite covers parsing, policy/category freshness and cookie I/O.
Wrapper callback tests also need real UI events, withdrawal and StrictMode replay.

Server rendering, campaign capture and browser gates use the same single-cookie
parser and timestamp limits. Pass the same cookie name and maximum age to the
server reader and provider. The provider filters out undeclared categories.
Write or remove the cookie before updating its mirror. On a storage signal,
focus, visible tab or restored page, read the cookie again. Never trust the
storage event value or replay a choice on the user's behalf.
