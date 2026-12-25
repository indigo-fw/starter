# Purchase attribution and consent storage

The server-only implementation in `lib/purchase-attribution.ts` stores a
customer's latest explicit analytics decision and bounded checkout attribution.
It has source-level isolated PostgreSQL acceptance and normal owned-migration
registration. Protected consent/capture APIs, expiry registration and an opt-in
browser adapter are implemented. The private native binding API is qualified
separately. Consumer composition, actual HTTP/browser and package qualification,
automatic production of eligible events and delivery remain unfinished.
No live sender is installed.

## Consent identity

Resolve user, deployment, site and measurement stream on the server. The
decision API is for an explicit user choice. Never call it as an automatic grant
from a cached cookie. Each command supplies a UUID and the expected prior server
revision. A successful decision mints a new server revision. Exact command
replay returns that revision without extending time or deleting later captures.
Changed payloads, stale expected revisions and backward decision times refuse.
Keep the latest decision for the account lifetime so an old command cannot
become a fresh initial grant after pruning.

Every new decision atomically deletes that user's captures for the site,
including when consent is withdrawn or a new policy/stream is accepted. Capture
requires the exact currently granted server revision and current policy digest.
That digest covers the policy version and complete sorted category set. Both
capture and decision serialize on the account fence and site consent key.
Capture racing with withdrawal cannot leave a usable old record. A later grant
gets a new revision; an old capture request remains refused.

PostgreSQL UUID columns normalize before hashing locks or commands. Text-backed
user and organization identities preserve their exact stored spelling. A command
UUID is an idempotency token, not authorization or a consent revision chosen by
the browser. The server revision is freshly generated only after the compare
and account checks succeed.

## Checkout capture

The caller supplies authenticated actor/account context and server-resolved
deployment/site/stream. A trusted SQL-only checkout authorizer runs through the
same transaction and must establish the original current actor/account/kind
and checkout state. A return URL, browser quote or callback field cannot provide
that authorization. No provider request belongs inside this transaction.

Only the numeric gtag client/session ID forms are accepted. Capture time comes
from the server, and expiry is at the actual session start plus 24 hours.
Future/expired sessions and missing or stale consent skip explicitly. The
checkout key has one capture globally within its deployment and kind. Same
capture replay preserves ID and expiry; conflicting ownership, IDs or origin
cannot overwrite it. Expired unbound captures can be replaced after current
authorization. Bound records require separate correlation/delivery handling.

Internal reads require the complete actor/account/origin/stream/checkout scope,
current policy, current matching consent revision, an unexpired record and an
unblocked account. They return server-internal identifiers, not a browser payload
or permission to send. The bounded expiry function removes at most 500 locked
rows per transaction and can be repeated. The background-only module worker now
registers a 15-minute cron through the shared scheduler. Each tick uses one cutoff
and at most ten batches (5,000 captures). Storage failures propagate to the
scheduler. Cleanup never requires analytics to be enabled and does not remove
checkout origins, consent decisions or financial records. Further backlog waits
for the next tick; this is a bounded sweep, not a strict deletion deadline.

## Storage and privacy

`database/0001_purchase_attribution.sql` owns the two tables and their composite
consent binding, immutable capture identity and account-write triggers. The
original candidate descriptor pins its exact LF bytes. The normal module manifest
now selects the same version. The initial isolated test applies it with the real owned
migration runner after normal ORM/module setup, then verifies exact no-op replay.
That initial candidate test is separate from the later normal installation
checks. Do not copy its receipt into an owner database or modify the accepted SQL.

Privacy hooks are named and always registered by payment deps, including their
installation template. Disabling analytics must not disable portability or
erasure. They skip genuinely uninstalled storage; partial storage or an installed
receipt with missing tables refuses both cleanup and export. Exports select only
the actor's records, cap each collection at 5,001 and refuse above 5,000 before
adding anything to the bundle. Erasure removes the installed tables' actor data after the
normal durable account fence, which remains blocked against stale callbacks.

The tables retain consent metadata and browser client/session IDs, but no API
secret, card data, email, merchant resume credential, prompts, characters or
arbitrary provider payload. User/account foreign keys and the composite consent
reference prevent cross-owner or cross-origin attachment. Native payment
binding columns are reserved but not exposed by a binding API yet.

## Verification boundary

The dedicated `purchase-attribution.db.test.ts` runs only in the owned synthetic
fixture with `INDIGO_PURCHASE_ATTRIBUTION_FIXTURE=true`. Native checks cover
command and capture replay, compare-and-set refusal, concurrent retries and
withdrawal, policy changes, scope refusals, expiry, privacy bounds/missing
storage, permanent erasure fences, composite foreign keys and immutable SQL
identity. The actual owned runner applies one candidate and replays zero.
The ordinary fixture's 101 ORM/29 owned baseline is separate from this extra
candidate receipt. A separate normal-runner acceptance covers fresh framework
installation and upgrade from the retained prior 15-version module definitions.
Both produce 92 ORM/16 owned receipts and replay with zero applied versions.
Missing SQL refuses readiness before upgrade. A deliberate existing-table
conflict leaves the prior state and no partial payment receipt. Actual capture,
withdrawal and privacy pass on both normally installed databases. Temporary
databases, clients, processes and the fixture lease close separately. This is
Windows source acceptance; compiled profiles, actual browser consent, native
payment correlation and all live-service gates remain open.

## Protected API and original checkout site

The payment module declares `purchaseAnalytics.consent`, `recordConsent` and
`captureCheckout`. They use ordinary protected procedures and are hidden from
MCP. Only the explicit choice accepts a granted/denied status; a cached cookie
cannot grant server consent. Commands carry expected revision and a fresh
command UUID. Client input cannot choose an actor, organization, stream, policy,
deployment or site. The consent read withholds an erased or fenced account.

`config/purchase-analytics.ts` owns `resolvePurchaseAnalyticsRequestConfig` and
defaults to null. A configured mapping must bind the actual registered site
slug to stable site/deployment UUIDs, the exact request origin, stream and
current consent policy. The resolver checks the actual Host and same-origin
mutation header. Production mappings require HTTPS. Forwarded-site headers
and checkout return URLs do not select the destination.

`0002_checkout_analytics_origins.sql` adds a separate immutable, fenced origin
record. Subscription, manual renewal and token-pack reservations persist it
inside their original account-write transaction, before invoking the provider.
No browser client/session ID is collected at reservation time. The optional
subscription DI resolver/writer pair composes this without module runtime
imports. Missing origin persistence aborts before any provider side effect.
Default disabled configuration preserves the existing checkout path.

Capture resolves the original organization from the exact actor/site/origin/
stream/checkout record. It then rechecks that record, current membership and
pending unconfirmed checkout through the same borrowed transaction. A different
brand, account or completed checkout cannot reuse a return URL as authorization.
The supplied default authorizer covers subscriptions and token packs, not store
orders. Projects adding another checkout kind must supply its real reservation
writer and SQL ownership proof. Merely accepting the kind in the API does not
activate it.

Always-on privacy export includes checkout origins when version two is installed.
Missing installed storage refuses export/erasure; genuine version-one-only
storage retains its earlier compatibility. Erasure deletes origins and browser
captures and keeps the durable account fence. Accepted version-one and version-two
SQL bytes must remain unchanged.

The later protected-caller fixture uses the actual tRPC context, procedures,
native reservations, current membership and PostgreSQL. Authentication responses,
session-invalidation and rate-limit services are synthetic substitutions; this
does not prove actual HTTP cookies, browser sessions or live requests. Fresh
installation and version-one upgrade each run the same payment/checkout/privacy
regressions. The expected version-two DDL conflict preserves all sixteen prior
owned receipts and the prior organization and leaves startup refused. Consumer
adoption and packaged profiles remain separate from upstream source acceptance.

The November 11 `native-media-purchase-endpoints-20261111-d` run passes 50
native cases on each fresh/upgraded database (eight protected-caller cases,
two installed-storage cases, fifteen paid-grant and twenty-five pack cases).
The expired-capture case runs the actual bounded retention handler with tracking
disabled, a synthetic future clock and native PostgreSQL. Origins and consent
remain. Four separate unit cases verify scheduling registration, a shared cutoff,
the ten-batch ceiling and propagation of storage failure. Starting the live cron
transport is not part of this handler qualification. All seventeen migration/test
children close; three disposable databases are dropped, the owned cluster stops
and its lease releases. Receipt SHA-256:
`9860b913e7c29ee7f787e587abc847ac3758d02bee2ebbf9a4a13c7ce0b096d9`.

## Browser composition

`components/PurchaseAnalyticsConsentProvider.tsx` is an opt-in replacement for
the core `ConsentProvider`, under the application's existing auth/tRPC providers.
It keeps core storage, categories, policy and callbacks. It sends server decisions
only from explicit accept/reject/save/withdraw events. A restored guest grant can
reopen settings after login when the account has no recorded decision. Neither
hydration, StrictMode setup, login nor an old cookie grants server consent.
The server independently checks the expected actor and the displayed policy
before granting. Withdrawal remains valid when the policy text changes.

Projects must configure the same policy version and category set in this wrapper
and the server resolver. Keep the server resolver null until that mapping and
schema upgrade are reviewed. The framework's current public layout still uses
core ConsentProvider; this new wrapper is not automatically installed there.
The consumer has not adopted these runtime files or changed its active rehearsal
schema. Projects replacing the public layout compose the wrapper deliberately;
this work does not change site/domain or age/region policy.

`PurchaseAnalyticsBrowserClient` retains one active choice and one replaceable
pending choice. Superseded grants are withheld. Failed requests block capture;
an explicit retry retains the exact command UUID and expected revision after
reply loss. `onAnalyticsResult` reports failure to custom UI, which should offer
`usePurchaseAnalyticsBrowserSafe()?.retryDecision()` or a fresh explicit choice.
There is no automatic retry or grant restoration after remount. Connections abort
on cleanup and reopen safely during React's development StrictMode replay.

Capture reads the actual already-initialized tag's client and session IDs only
after current local and server consent agree. The destination comes from the
server. Missing tags, callbacks or valid IDs skip; no script, cookie parser,
identifier or acquisition source fallback is created. The two `get` callbacks
have a shared 750 ms limit and honor cancellation. No API secret or purchase
event is present in the browser adapter.

Normal subscription, renewal and pack responses now include the server-owned
checkout UUID, overriding any similarly named provider property. The account
billing page and its install template pass that ID through the optional browser
context before hosted checkout navigation. Portals retain their direct path.
Absent wrappers leave checkout behavior unchanged. Attribution gets at most one
second, cancellation reaches pending reads, and navigation proceeds even if
analytics rejects or never replies. This does not create, cancel or retry a charge.

The jsdom tests exercise real core cookie/context actions with synthetic auth/RPC
and tags. Native tests separately compose the same browser controller with real
protected callers and PostgreSQL. Neither is actual Chrome, network-cookie auth
or Google ingestion proof. Real HTTP/browser acceptance, consumer adoption,
compiled profiles, charge binding and durable delivery remain mandatory.

Reference checked 2026-11-11: Google's
[tag get API](https://developers.google.com/tag-platform/gtagjs/reference#get).

The final November 11 `native-media-purchase-endpoints-20261111-h` run passes
53 native cases on each fresh/upgraded database, including eleven protected
purchase cases. The current UI/adjacent unit run passes 154 cases. The grants
reject unseen policies and changed actors; denial also succeeds after the
displayed policy drops the analytics category. Existing checkout/payment
regressions remain green. All seventeen native children close; three temporary
databases are removed and the cluster stops/releases. Receipt SHA-256:
`3afd3901bb11cd0b60a51a013ab7e1a5d3ad583c25d4419c3cece7abffe2531b`.

## Native charge binding

`bindPurchaseAttribution` is server-only. Its caller must derive the current
policy and exact scope from trusted configuration and the original checkout,
never from a callback payload or browser input. The binder checks the immutable
origin before acquiring the actor fence, then rechecks it in the same transaction
as the consent lock and native checkout evidence read. The reader must use that
transaction and may not contact a provider. For subscription and pack evidence,
see [original checkout payment links](../core-subscriptions/CHECKOUT_PAYMENT_LINK_NOTES.md).

Binding requires a current, unexpired and consented capture and a positive
settled charge at or after capture, before its expiry. Missing, refunded or
out-of-session evidence skips. A different scope or an already-bound charge
with conflicting identity refuses. Concurrent exact replay uses the same
capture and native payment UUID; the database prevents the same charge from
being bound to another checkout in the deployment. Denial and erasure continue
to remove the capture and withhold stale writes. No account, checkout or ledger
is altered by binding.

Native tests use actual synthetic merchant approval, reservation, consent,
capture, subscription/pack credit and committed receipt evidence. They verify
positive bindings, duplicate charge refusal, refunds, stale policy, foreign
origin, withdrawal and erasure fences. The current 107-case fresh/upgrade
qualification is recorded in the linked subscription notes. The optional
delivery worker uses this binder and revalidates the capture before sending.
The queue references the capture so withdrawal and erasure detach it through
the database. See [durable delivery](GA4_PURCHASE_NOTES.md#durable-delivery).

The 0004 correction review references only a submitted delivery. An attached correction is exported with the actor's capture. Withdrawal and erasure detach the capture, and delivery expiry cascades to its correction. No new browser identifiers are stored.
