# GA4 purchase preparation

`lib/ga4-purchase.ts` prepares a browser data-layer event and a Measurement
Protocol body from one committed native payment and its persisted attribution.
It performs no network request, credential lookup, database write or browser
emission. It is not registered with fulfilment or startup.

The caller must first authenticate the native payment, resolve its owning
deployment/site/organization and prove settlement. A redirect, subscription
activation, client quote or affiliate conversion hook is not that evidence.
`nativePaymentId` is the immutable native charge receipt identity. Each renewal
needs its own ID; redelivery must reuse the existing one. The helper hashes the
deployment, payment kind and native charge UUID into a stable transaction ID
shared by both transports. Processor references, customer IDs, email, character
names, private product descriptions and arbitrary metadata are not emitted.

Attribution must be stored server-side and bound to that payment and its exact
deployment/site/organization/measurement stream. Supply actual browser gtag
client and session IDs with capture-time consent, plus current consent read at
dispatch time. Both consent states must permit analytics. The supported ID
format is the numeric gtag client/session form, not raw cookie serialization.
Missing, foreign or expired attribution is an explicit skip. No identifiers,
sessions, engagement duration or acquisition channel are invented. Advertising
consent is explicitly denied in the prepared server body.

The local policy requires capture after session start and before settlement,
and dispatch within 24 hours of session start. It rejects future payments and
payments older than 72 hours. This intentionally skips later off-session
renewals without fresh valid attribution. The recorded payment time is emitted
in microseconds and is never replaced with dispatch time. Zero-value trials
and non-settled/refunded states do not prepare a purchase. Currency uses the
existing two-decimal payment contract. Revenue excludes separately supplied tax
and shipping, which must come from trusted server accounting and cannot exceed
the paid total. The single aggregate item contains only the payment kind.

The returned copies do not share mutable item data. Use the server-returned
browser event as-is after authorization; do not reconstruct its amount or
transaction ID from browser inputs.

The optional subscription module now supplies a bounded native reader for
recorded subscription payment grants and token-pack receipts. See its
[purchase evidence notes](../core-subscriptions/PURCHASE_EVIDENCE_NOTES.md).
Other billing modes or store orders need their own explicit evidence adapters;
missing receipt data cannot be fabricated from activation or checkout state.

The attribution storage implements explicit consent revisions, checkout capture,
scoped reads and privacy handling. The normal payment module manifest selects
its owned SQL, with separate fresh/upgrade/replay/failure acceptance. Capture
has protected consent/capture API wiring and original checkout-site persistence.
An opt-in browser consent and capture adapter is available. Consumer composition
and actual HTTP/browser qualification remain open.

### Bun entry compatibility

The custom Bun server and Next.js share payment and subscription registrations.
The checkout request can therefore invoke a callback registered by Bun, and
the background worker imports the same evidence readers and transport. These
modules use the shared server runtime guard, which refuses execution in a
browser and supports both server entry points. Their database scope and
transport contracts are unchanged. The real Bun entry import test includes
the indirect registrations and worker imports, using an inert loopback
database address and no credentials.
See [attribution storage](PURCHASE_ATTRIBUTION_NOTES.md).

## Durable delivery

The optional background worker discovers unexpired captures, binds their exact
native charges and queues eligible purchases. Configure
`purchaseAnalyticsDelivery` alongside the request resolver only after reviewing
the deployment, registered origins, current policies and streams. The worker
requires known tax and shipping amounts. The project composition supplies the
native subscription and token-pack readers by default when a deployment opts
in. A project can supply its own readers for other verified payment sources.
Missing breakdowns withhold the event. The shipped configuration leaves this
worker inactive.

### Stripe checkout amounts

Stripe one-time payment completion uses the verified Checkout Session totals
and original PaymentIntent reference. Authenticated inspection can supply the
same evidence after checking the paid, captured charge. For subscriptions,
the verified original invoice must match its single paid InvoicePayment,
PaymentIntent and charge. The invoice total, paid amount and tax sum must
reconcile. Customer balances, overpayment, credit notes, unverified or
conflicting money withhold the breakdown. Stripe's shipping cost supplies
the amount after discounts and before shipping tax. That tax remains part
of the purchase tax total. An explicit zero total supports zero shipping.
[Stripe Checkout Session](https://docs.stripe.com/api/checkout/sessions/object),
[Stripe Invoice](https://docs.stripe.com/api/invoices/object).

The subscription module owns `0004_checkout_payment_amounts.sql`. Native
fulfilment records the amounts alongside the exact accepted checkout and
committed grant or token-pack receipt. A repeat observation with the same
amounts has no effect. A conflicting observation permanently withholds the
breakdown for that checkout. The record contains the checkout ID, receipt
digest and the two amounts. Old receipts and providers without this verified
evidence remain unknown. The borrowed-transaction reader locks the record
and rechecks its digest and settled state before GA4 can use it.

The isolated Windows source fixture passed 117 native cases on each fresh and
upgraded database at 92 ORM and 20 owned receipts. The upgrade retained all
19 predecessor receipts and the seeded checkout, subscription and grant.
A conflicting primary-key index left the new table and receipt absent and
startup refused. Exact replay applied zero migrations. The delivery tests use
the committed Stripe-shaped amounts for a synthetic subscription, withhold a
conflicted pack observation and verify that its queued purchase stays unsent.
All 17 child processes closed and the three owned databases were removed.
The fixture stopped and released its lease. The focused Stripe/GA4 unit suite
passed 75 cases. Fixture receipt SHA-256:
`51bc30dc221362394f0c10db7d0ed9131abf1838c647dbb4faf999d7aed6ca65`.

The database stores the stable transaction ID, a financial digest, the capture
reference and attempt state. It reconstructs the request for every send. The
digest includes the stream and exact event amounts and timestamp. The queue
keeps browser IDs and transport credentials out of its rows. Withdrawal or
erasure removes the capture reference and the linked delivery from the account
export. The expiry sweep removes detached and terminal receipts at capture expiry.

The worker commits the attempt before transport. Before sending it locks the
current consent and rechecks the original checkout, current payment and amount
evidence. The protected transaction holds the capture while transport runs for
up to five seconds within its remaining consent window. Preflight failures can
retry after a delay. Changed evidence cancels the attempt. HTTP responses record
submission or rejection. Lost responses and abandoned attempts record an
uncertain outcome without resubmitting. See the [Measurement Protocol response
contract](https://developers.google.com/analytics/devguides/collection/protocol/ga4/reference#transport).

`createGa4PurchaseTransport` accepts a server-side secret resolver scoped by
measurement ID and an explicit Google collection region. Keep the resolver in
server configuration. Treat `submitted` as receipt of the HTTP request and
verify ingestion separately. Actual consumer upgrades, compiled profiles,
provider-specific accounting beyond the supported Stripe flows and live
verification remain open.

The Windows source fixture passed 115 native cases on each fresh and upgraded
database at 92 ORM and 19 owned migrations. It preserved the 18 predecessor
receipts and prior financial rows. A conflicting index rolled back the delivery
table and migration receipt. The tests exercised discovery from settled charges,
concurrent claims, withdrawal, refunds, policy and amount changes, preflight
retry, uncertain outcomes and expiry with a synthetic transport. The 91
focused unit cases also passed. Fixture receipt SHA-256
`cad287d45a1b5ea859973520fb2468dbe2f17fc897c1d412db3f65f0718a162d`.

The focused synthetic tests cover amounts/currency, timestamp units, identical
browser/server IDs, replay and new charge/deployment identity, denied consent,
foreign scopes, missing attribution, stale sessions, invalid inputs and no
network calls. They neither send customer data nor qualify a runtime package.

References checked 2026-11-11:

- [Measurement Protocol reference](https://developers.google.com/analytics/devguides/collection/protocol/ga4/reference?client_type=gtag)
- [Sending web events](https://developers.google.com/analytics/devguides/collection/protocol/ga4/sending-events?client_type=gtag)
- [Purchase event](https://developers.google.com/analytics/devguides/collection/protocol/ga4/reference/events#purchase)

## Full token-pack corrections

The server-only review accepts a submitted transaction ID, trusted scoped receipt readers and a normalized external settlement snapshot. It compares exact provider, account, environment, reference kind, reference, currency and gross amount. A full refund needs complete refund coverage at the same cutoff and no unresolved disputes. Missing, stale, future, partial, orphan or conflicting evidence stays withheld. An offline match cannot authenticate the file or prove ingestion.

The 0004 migration reserves one attempt per purchase. Before transport the worker rechecks current consent, original scope, native receipt, ledger and submitted financial digest under locks. It uses the original transaction ID, items, value, tax and shipping in the [refund event](https://developers.google.com/analytics/devguides/collection/protocol/ga4/reference/events#refund). It does not invent a visit for a backend reversal. Both the attribution session limit and capture expiry apply. Already expired captures and subscription disputes need independent review. An interrupted attempt stays uncertain. The review never changes money, grants or access. No automatic dispatch or live transport is installed.
