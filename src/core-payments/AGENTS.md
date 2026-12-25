# core-payments — AGENTS.md

Multi-provider payment infrastructure — provider registry, Stripe integration, transaction tracking.

**Project owns:** Provider configs (`config/payment-providers.ts`), `config/deps/payments-deps.ts`, webhook routes.

## Org Scoping

Payments are org-scoped, not user-scoped: `saas_payment_transactions.organizationId` is required (FK, cascade); `userId` is optional attribution only. Resolve the org via DI `resolveOrgId` — never key transactions by user.

## DI (`setPaymentsDeps()`)

`getEnabledProviderConfigs`, `getPlan` / `getPlanByProviderPriceId` / `getProviderPriceId`, `resolveOrgId`, `broadcastEvent`; optional: `getActiveSubscriptionForOrg`, `handleSubscriptionWebhookEvent` (subscription fallback for `dispatchPaymentEvent` — without it recovered subscription payments cannot be fulfilled).

## Provider Registry

`registerPaymentProvider(id, factory)` — Stripe built-in, others (e.g. `core-payments-crypto`) register via side-effect import.

Cross-module: Stripe customer lookup uses optional `getActiveSubscriptionForOrg` from DI.

## One-Time Payment Webhook Registry

`registerPaymentWebhookHandler(metadataType, handler)` (`lib/webhook-registry.ts`) — checkouts tag
sessions with `metadata.type` ('store_order', 'token_pack', …); modules register their handler from
`config/deps/*` wiring and every provider webhook route consults the registry. New one-time purchase
flows plug in without editing provider routes. Handler throw → route 500s + releases its idempotency
claim → provider retries. Explicit purchase types without a handler fail retryably; only untyped events use subscription handling.
Providers declare `supportsOneTimePayments` in their config; UIs must check it before offering
one-time checkouts.

`dispatchPaymentEvent()` (same file) is that routing as one function: registry handler by
`metadata.type`, else `PaymentsDeps.handleSubscriptionWebhookEvent` (optional DI — project wires
it to core-subscriptions' `handleSubscriptionWebhookEvent`); throws `NOT_IMPLEMENTED` when nothing
can take the event so the caller releases its idempotency claim. Routes still inline the same two
branches and may switch to the helper.

## Test and live mode (`lib/payment-mode.ts`)

Every request to a gateway passes `assertPaymentsAllowed()` first. Both settings are off by default:

- `PAYMENTS_MODE=live`: real gateways with the live credentials. Anything else is test mode, which
  reads `INOVIO_TEST_*` and `NOWPAYMENTS_TEST_*` and uses the NOWPayments sandbox.
- `IS_PRIMARY_BILLER=true`: this installation, and only this one, renews, retries and reconciles.
  Live charges need it too.

Live mode or live credentials are refused with `MOCK_AI=true` and on a local or staging address.
Test payments carry `test: true` in `raw_request` and stay out of the revenue reports.
`PaymentModeNotice` tells customers, `BillerStatus` tells staff.

Breaking change for existing installs: a live Stripe key needs both settings, a sandbox NOWPayments
account needs the new names, and `NOWPAYMENTS_SANDBOX` is gone.

## Inovio cards (`lib/inovio/`, `providers/inovio-provider.ts`)

Inovio has no hosted page and no subscriptions. The app shows its own card page
(`cardPagePath`). The browser sends the card number straight to Inovio for a token, and the
number never reaches this server. The security code and the expiry date come with the token.
The code is passed on in that one request and is never stored, logged, queued or returned.

- `card-state.ts`: one `saas_payment_transactions` row per order, moved only by CAS on its
  stage. Every attempt has its own order reference, so a lost answer is looked up, not
  charged again.
- `stored-card.ts`, `card-seal.ts`: the saved card reference, encrypted with `ENCRYPTION_KEY`.
- `saved-cards.ts`: the cards a buyer may pay with again, only by the owner of the payment.
  Brand and last four digits are all the browser gets. A removed card is never charged again.
- `card-events.ts`: one claim per outcome. Browser answer, postback and sweep may race.
- `postback.ts` requires a valid signature for refunds, disputes and card updates.
  Unsigned purchase results can only trigger a gateway lookup. With
  `INOVIO_POSTBACK_REQUIRE_SIGNATURE=true` a missing secret returns 503.
  A credit has a transaction ID of its own. Real ones carry no TRANS_AMOUNT: the amount is
  the negative line of the order, and PO_VALUE is what is left of it, 0 after a full refund.
  A locked payment and the receipt commit together. Credits without a readable amount,
  with another currency or above the price go to staff.
- `refundCardPayment` sends back all that is left or a part. A part keeps the purchase, and the
  report of the gateway about it is recognised by its amount and not counted again.
- `renewals.ts` implements `RenewalProvider`. core-subscriptions decides when to charge
  (`lib/app-renewals.ts`, hourly with dunning).
- `sweep.ts` runs with the approvals job and settles what nobody reported.

Without the six required settings of the current mode (`USERNAME`, `PASSWORD`,
`MERCH_ACCT_ID`, `SITE_ID`, `PRODUCT_ID`, `GATEWAY_API_SECRET`) the provider does not load.
`INOVIO_API_BASE` accepts only the real gateway or a loopback stub (`testing/inovio-stub.ts`).
Page and route files are in `_templates/`. The page has its own CSP, which allows the gateway and
bank frames and no analytics: set `cardPagePolicy` (`card-page-policy.ts`) as `pagePolicy` in
`src/config/proxy.ts`. What it stops is logged by the `checkout-csp` route.

## Reconciliation (`lib/reconciliation-service.ts`)

Runs only with `IS_PRIMARY_BILLER=true`. Two sweeps, one set of invariants. **Daily** (`reconcileStalePendingTransactions`, via dunning →
`runReconciliation`) covers PENDING rows older than 24 h and is the only one that may fail or
abandon. **Approvals-only** (`reconcileRecentApprovals`, cron `jobs/reconcile-approvals.ts`,
every 30 min, worker role, registered explicitly in `server.ts`) covers rows 10 min – 24 h old,
oldest first, ≤200 per run, and acts solely on an explicit provider `successful` — `failed` /
`pending` / `unknown` / errors change nothing. Both share the CAS, the `reconcile:<txId>` key and
`getConfiguredProviderChecks()`, so they may overlap each other or a late webhook and never
double-fulfil. The row is the state machine: every
write is a CAS on `status = pending`, so a late webhook always wins. A row the sweep moves to
SUCCESSFUL is **fulfilled** through `dispatchPaymentEvent` with a synthesised event
(`payment.completed` for a registered one-time type, else `subscription.activated`), idempotency
key `reconcile:<txId>` — never the provider event id. Fulfilment failure keeps SUCCESSFUL (money
was taken), records `rawResponse.reconciliation.fulfilment = 'failed'` and counts
`fulfilmentFailed` → manual fulfilment. Checkers answer `successful | failed | pending | unknown`:
only an explicit `pending` (or no provider record) ages into `abandoned` → FAILED after 24 h;
`unknown` (outage, auth, rate limit) never does. Rows without `providerTxId` use the checker's
optional `findByMerchantReference`, else abandon on the same rule. A provider webhook landing
later may still resurrect an abandoned row (NOWPayments does).

## Subscription payment evidence

subscription.paid carries a typed paymentReceipt from verified provider handling. Stripe paid/succeeded invoice events share invoice identity; generic subscription updates are not payment proof. The subscription module owns durable allowance receipts and replay. See ../core-subscriptions/PAYMENT_GRANT_NOTES.md when integrating that optional module; do not infer a paid allowance from metadata alone.

## Checkout currency

Plan and pack currency defaults to USD for compatibility. Resolve it from server configuration; never reinterpret the amount from a client-selected currency. Stripe recurring prices must match configured currency/amount/interval before checkout, and coupons and crypto invoices retain that currency. These cents APIs reject unsupported minor-unit scales. See CURRENCY_NOTES.md.

Billing-profile setup uses registerBillingProfileLifecycle from lib/billing-profile-lifecycle.ts in project deps and the install template. Preserve its named cross-bundle hook and idempotent per-organization insert; see BILLING_PROFILE_NOTES.md. This creates billing identity only, never a purchase or entitlement. Keep personal ownership proof atomic with creation. Never backfill from membership or adopt a shared or existing profile. Preserve the named export and erasure guards.

Payment provider registration is process-wide across startup/tRPC/webhook bundles. Built-ins must not overwrite an extension. Named registration is idempotent, replacements evict cached clients, concurrent initialization is single-flight and removed/replaced in-flight clients refuse. Keep the bounded registry and explicit eviction.

One-time token-pack settlement requires typed verified paymentReceipt plus checkoutPaymentStatus. Stripe completion and full refund share the payment intent identity; event IDs alone cannot deduplicate money. See ../core-subscriptions/TOKEN_PACK_CHECKOUT_NOTES.md.

inspectCheckout is an authenticated processor read, never a new charge. Original checkout/payment/customer/term evidence must agree before recovery. Source and consumer qualification remain separate; see ../core-subscriptions/CHECKOUT_RECONCILIATION_NOTES.md.

Webhook handler registration is process-global across startup and Next.js route bundles, bounded to64validated types and observed in memory telemetry. Keep explicit clear/replacement semantics and never acknowledge a typed purchase when its handler is absent. See WEBHOOK_ROUTING_NOTES.md.

Offline settlement comparison uses lib/settlement-evidence.ts. Scope by provider/merchant/environment/reference kind, keep missing refunds unknown and preserve explicit cutoff/ambiguity. A match never authenticates a processor file or authorizes payment effects. Read SETTLEMENT_EVIDENCE_NOTES.md before integrating it.

GA4 purchase preparation is pure. Bind committed native charge
identity to exact consented attribution; never use a subscription ID, return URL
or affiliate hook as payment proof. Read GA4_PURCHASE_NOTES.md before wiring it.

Purchase attribution storage uses explicit server consent revisions and current
policy. Privacy and bounded background expiry stay active when tracking is disabled.
Protected consent/capture procedures derive the site from server configuration;
checkout origin is stored atomically before provider creation. Install the module's
owned SQL before startup. The browser consent wrapper is opt-in; consumer
composition, HTTP/browser proof and delivery remain open. Read
PURCHASE_ATTRIBUTION_NOTES.md before enabling capture or delivery.
Native charge binding rechecks the original origin, current consent and the
borrowed-transaction checkout reader. The optional delivery worker discovers
these captures and stores one attempt per transaction ID. It rechecks consent,
stream and financial evidence before transport. Preserve the bounded send,
uncertain outcome handling and capture expiry. See GA4_PURCHASE_NOTES.md.

Full pack refund measurement requires the previously submitted transaction, a fresh complete scoped processor snapshot and current consent. Use lib/purchase-refund-review.ts only with a trusted server adapter. Never retry a reserved or uncertain outcome. No live refund sender is registered.
