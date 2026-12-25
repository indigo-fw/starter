# Original subscription checkout payment evidence

The subscription module owns `0003_checkout_payment_links.sql`. It adds an
immutable one-to-one association between a native checkout and its actual paid
grant receipt. Composite foreign keys bind the same account, provider,
subscription, checkout kind and original processor checkout reference. The
migration does not guess historical associations or alter existing receipts.
Keep its accepted bytes unchanged.

`recordVerifiedCheckoutPayment` requires a borrowed transaction and the original
actor's write fence. Only verified processor evidence may call it. It matches
the fulfilled and accepted checkout, positive money, the original reference,
the reserved quote where present, exact native paid time, and the grant's
validated allowance credit. PostgreSQL hashes the native receipt tuple before
JavaScript can discard sub-millisecond timestamp precision. A matching retry
returns the original grant ID; a different receipt or checkout cannot replace it.

A verified paid activation can record its link after native fulfilment when
the callback also proves the original checkout reference. If the invoice comes
later, the existing verified checkout inspection path records the link in the
same transaction as the checkout confirmation. A later renewal can credit its
own grant but cannot close or link an older checkout when its original invoice
does not match. Do not infer a link from the current subscription term,
affiliate conversion, a return URL or an event ID. Providers without exact
evidence, unsupported billing modes and old unlinked receipts remain unavailable.

On a new checkout with a recorded analytics origin, Stripe copies the app
checkout UUID to subscription metadata. Only the original subscription-create
invoice supplies this selection. The handler matches the recorded checkout
and origin to the same provider account, then inspects the actual Checkout
Session, invoice, charge and current native grant. It can finish an exact
checkout while activation is attaching it or link an already fulfilled
checkout without changing its timestamps, discount or allowance. A fulfilled
checkout with its link already present skips the extra processor read. A paid
invoice received before the subscription exists still follows the existing
webhook retry path. Renewal invoices, unconfigured origins and foreign
checkout hints do not get the expanded selection.
See [Stripe Checkout creation](https://docs.stripe.com/api/checkout/sessions/create)
and [invoice subscription metadata](https://docs.stripe.com/api/invoices/object).

When the verified processor supplies accounting amounts, both paths can
record them in `0004_checkout_payment_amounts.sql` after proving the exact
original checkout and grant link. One-time pack fulfilment uses the same
owned table with its native pack receipt. Preserve billing replay and leave
amounts missing or withheld on incompatible evidence. See the
[purchase reporting notes](../core-payments/GA4_PURCHASE_NOTES.md#stripe-checkout-amounts).

`readCorrelatedCheckoutPurchase` borrows the caller transaction and resolves the
charge from the original actor, account, current membership and accepted
checkout. Subscriptions require the immutable link and unchanged receipt digest.
Token packs already carry their own checkout foreign key; the reader verifies
the native grant/pack credit and withholds observed refunds. A fenced or erased
actor has no result. This is committed native evidence, not proof of complete
processor refund/settlement coverage.

Checkout portability includes the associated native payment UUID, but no
processor checkout reference, resume credential or evidence hash. Erasure
retains the organization-level financial association while scrubbing the
checkout's actor and resume URL. After erasure the actor no longer sees it in
portable checkout data. Payment attribution privacy separately removes browser
IDs and its recorded origin.

The November 11 Windows source fixture passes 107 native cases on each fresh
and upgraded database. Both finish at 92 ORM and 18 owned receipts, replay
zero migrations and preserve existing records. The upgrade retains all 17
predecessor receipts and a prior organization, checkout, subscription and grant
with no invented link. A conflicting DDL function rolls back both new indexes,
the table and its receipt and keeps readiness refused. Real native tests cover
verified recovery, later-invoice confirmation, renewal refusal, replay,
rebinding, receipt precision, ownership, erasure, refunds and purchase binding.
All 17 children close, three marked databases are dropped and the fixture stops
and releases its lease. Receipt SHA-256:
`1462414da73c0d10f4763dd47b879d7db5686e19ba4e1b779fd593848adf16cb`.

This qualifies the source and isolated synthetic processor only. The active
consumer migration schema and its packages stay unchanged. Real billers,
complete refund evidence, browser HTTP, analytics delivery and cutover remain
separate gates.

The callback-order checkpoint passed 120 native cases on each fresh and
upgraded Windows database at 92 ORM and 20 owned receipts. It covered an
invoice before local subscription creation and retry during checkout
attachment, an invoice after fulfilment, duplicate callbacks and a foreign
checkout selection. The 86 focused Stripe and webhook cases passed. Exact
replay, deliberate DDL rollback and stopped/released cleanup passed.
Native receipt SHA-256:
`e39a7eaf79b135d8c0f835139123515b1c9e6936e34c09f9c384dc1a1eb7f3c6`.
