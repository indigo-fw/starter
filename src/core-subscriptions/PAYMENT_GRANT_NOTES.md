# Payment-backed subscription allowances

Migration 0026 adds saas_subscription_payment_grants. A receipt binds provider/payment reference, account, native subscription, plan, interval, exact period, payment amount/currency/time, allowance amount/bucket and its ledger ID. A unique provider/reference key deduplicates different delivery events for the same payment. This records verified payment evidence, not bank settlement or complete refund accounting.

grantPaidSubscriptionTokens applies to the rolling policy. It locks the account with NO KEY UPDATE, validates the current active subscription and exact paid period, and inserts the receipt plus token credit in one transaction. Financial holds roll back both. Retry of matching evidence returns without another credit, even after plan configuration or subscription status changes. Conflicting identity, ownership, amount, currency, time or period requires reconciliation. Replay and periodic checks also verify that the bound credit ledger exists. Zero-token plans retain a receipt without inventing a ledger credit.

The account lock matches periodic grants. By default a rolling allowance requires a fulfilled receipt for its current term; an activation/update notification alone cannot cause an initial grant. requirePaymentReceipt:false is an explicit opt-out for independently authorized, non-payment allowances, not a migration shortcut. Historical paid subscriptions need proved/imported fulfilment receipts before this gate is enabled.

## Verified event boundary

WebhookEvent.paymentReceipt is typed evidence supplied only by verified provider handling. The new subscription.paid branch grants the paid allowance for rolling mode; calendar installations retain their existing scheduling behavior. A failed paid grant propagates to the webhook caller so delivery handling can retry. A subscription must already exist and match the paid period; out-of-order delivery retries instead of guessing an account or overwriting a later term.

Stripe invoice.paid and invoice.payment_succeeded use the same invoice ID and stable paid_at timestamp. The adapter requires active subscription/customer/price/item agreement and exactly one complete, non-prorated plan line. It takes period boundaries from that invoice line. Free-trial invoices and subscription-update/proration invoices do not generate a full paid allowance. Multi-line, paginated or otherwise ambiguous full-cycle invoices require reconciliation. Provider calls in tests are mocked. The adapter passes such an invoice through as a no-op subscription.updated flagged with providerData.unreconciledPaidInvoice, so a verified event never fails webhook verification or makes Stripe retry it for days; rolling-grant installations refuse the flagged event with PRECONDITION_FAILED so the route alerts staff and the provider retries, while calendar installations ignore it.

Official reference: https://docs.stripe.com/billing/subscriptions/webhooks (checked 2026-10-21). An invoice recorded paid, including a zero invoice or an out-of-band payment, is not proof of processor settlement. Existing payment/refund reconciliation remains necessary.

## Compatibility and remaining work

Apply migration 0026 before enabling rolling receipt gates or processing subscription.paid. No legacy UUID namespace changes. addTokens may receive a server-generated ledger transactionId; duplicate insert failure rolls back its balance mutation, while receipt-level replay belongs to the caller.

The generic subscription lifecycle refuses ambiguous unreferenced history, earlier periods and webhook attempts to reopen terminal rows. It cannot order every pair of events with identical period dates. See SUBSCRIPTION_ACTIVATION_NOTES.md. The new handler does not silently activate an absent subscription, invent paid terms, import old receipts, or turn a crypto/legacy notification into payment evidence. Private Inovio/legacy fulfilment, historical receipt mapping, unsupported pricing adjustments and complete provider cutover remain separate work. Product rolling mode stays disabled until those paths are ready.

## Mixed interval recovery

Interval selection in rollingTokenGrant controls periodic eligibility. Verified successful renewals retain their payment-bound allowance even when an interval, such as monthly, is excluded from periodic sweeps. Operator recovery establishes that original paid receipt before the ordinary grant check; it must not replace the exclusion with a free calendar grant. Checkout confirmation requires the current-term paid receipt and its bound ledger independently of the remaining wallet balance.

The paid grant locks the writable billing account and exact provider subscription before accepting a new receipt or its replay. Supplied customer and local subscription identifiers must agree. A new allowance also requires any supplied processor price to match the recorded price. Replays compare the immutable receipt and ledger rather than today's price. This guard also applies to zero-token receipts. Stripe payment fixtures check the processor environment and propagate organization metadata when present.
