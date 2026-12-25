# Committed native purchase evidence

`lib/purchase-evidence.ts:readCommittedPurchase` reads an explicit subscription
payment-grant receipt or token-pack receipt. Its selector requires the receipt
UUID, organization and provider. The caller must authorize that organization
first and supply its own database client or transaction. The reader opens no
connection and performs one bounded joined SQL query through that client.
Foreign/missing selectors return null without disclosing whether another
account's payment exists. Invalid selectors fail before SQL.

For subscriptions, the joined parent must retain the same organization and
provider, and the bound ledger credit must match the receipt ID, organization,
amount, grant reason and metadata. The same `assertPaymentGrantCredit` check is
used by the existing paid-grant verifier, preserving its zero-allowance case.
The reader does not require a subscription to remain active or its current
period/plan to equal a historical paid term. Payment evidence and present
entitlement are separate. Each charge uses its durable grant UUID, never the
subscription or delivery-event ID. This covers recorded payment-grant receipts;
it does not synthesize missing receipts for other subscription billing modes.

For token packs, the linked credit must match the organization, original token
quantity, purchase reason and exact pack/provider/payment-reference/purchased
bucket metadata. A retained checkout, when present, must match the account,
provider and original quote and have accepted, fulfilled allowance state.
Untracked historical receipts may have no checkout. Recorded refunds return
`state: refunded`, including a checkout refund observed before its wallet
adjustment finishes and refund-before-credit receipts. Missing or inconsistent
positive evidence requires reconciliation rather than a guessed settled state.

For a correlated refund or referral, use packLedgerMatches on the locked receipt to check the original purchased credit and any recovered amount. A positive recovery requires an exact debit against the purchased bucket with matching pack, payment, amount and owner. Reversed debits and missing bucket evidence stay on hold. Zero recovery with no debit remains valid for spent tokens. A refund before any credit remains separate from a verified purchase.

The output contains native charge UUID, kind, organization, provider and the
verified payment receipt. It is trusted server-internal data, not a browser API
response. It omits customer identifiers, resume credentials and raw metadata.
The consumer can map these fields into core-payments' GA4 purchase preparation
after independently resolving the destination, exact consented attribution and
tax/shipping accounting. It must not expose the internal processor reference.
No analytics hook, sender, provider call or financial mutation is registered.

This is a snapshot of committed native payment and fulfilment evidence. It
does not establish bank settlement, complete processor refunds, merchant
approval, present user access, site ownership or analytics consent. In
particular, subscriptions have no complete refund ledger here. Refresh evidence
and authorization at eventual dispatch and retain processor reconciliation as
a separate gate. A read-only transaction is supported and does not reserve a
charge against concurrent future refunds or erasure.

The dedicated `purchase-evidence.db.test.ts` suite runs only with
`INDIGO_PURCHASE_EVIDENCE_FIXTURE=true` inside the separate owned native harness.
It covers exact account/provider/charge selection, replay, zero allowance,
missing/corrupt credits, mismatched parent and checkout, refund races and
composition into the prepared browser/server event. Adjacent paid-grant and
token-pack fulfilment suites qualify the shared invariant extraction. Source
tests do not qualify a compiled runtime, customer migration or live analytics.

Full pack refund analytics uses readCorrelatedPackRefund with both native checkout statuses, the same member and original purchase ledger, plus the exact reversal ledger when tokens were recovered. readRefundedPackAmounts rechecks the original receipt digest, tax and shipping. An original receipt without a credit, a subscription and an unresolved reversal are ineligible. Processor evidence is checked separately by the payments module.

## Acquisition reporting

The optional acquisitionReceipts SQL adapter reads native checkout receipts and local renewal decisions for a billing staff report. Supply checkoutObservations only where provider_reference refers to the native transaction ID. Distinct hosted references need a dedicated trusted adapter. Never match charges on amount and time alone. Report the first payment and a renewal separately. Inconsistent owners, evidence, unlinked checkout observations and partial refunds stay in review. A verified full pack refund removes the sale from net recorded revenue once. This read does not prove completeness of external refunds or permit awarding commissions. Configure only after migrations through 0007.
