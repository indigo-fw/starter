# Subscription activation and provider scope

Verified locally on 2026-10-21. Activation is implemented in subscription-activation.ts and re-exported from subscription-service.ts.

## Identity and concurrency

activateSubscription validates the account UUID, optional local subscription UUID, provider identity, field bounds and supplied period. It serializes activation through the organization's NO KEY UPDATE lock, then locks the selected subscription. The provider subscription reference remains globally unique in the existing schema. A reference already owned by another organization/provider/customer is rejected, never updated. Concurrent cross-account inserts compete on that unique reference; the losing transaction returns CONFLICT without acquiring the record.

Without a provider reference, implicit compatibility lookup is allowed only when there are no existing account/provider subscriptions (create) or exactly one unreferenced active/trialing/past_due record (update). More than one candidate, a referenced candidate or a terminal/historical candidate requires an explicit target. It never picks the latest record or an arbitrary LIMIT 1 result. Concurrent initial no-reference activation creates one row under the account lock.

Verified provider/reconciliation code may supply subscriptionId as a local target. It must already exist in the specified account/provider. If a provider reference is also supplied, it must agree. Missing or foreign targets fail; they do not fall back to creating a replacement. WebhookEvent carries this optional field and the handler forwards it to the same ownership checks. This is not an invitation to accept an unchecked browser-selected subscription.

## Update behavior and compatibility

New subscriptions retain null defaults for omitted dates/price. Updating an existing row preserves omitted period boundaries, trial end and provider price, and retains the customer when the event provides an empty customer string. Conflicting nonempty customer identities fail. The effective merged period must be positive when both boundaries exist. Activation returns the local subscriptionId and whether it created the row; existing callers may ignore the result.

updateSubscription, cancelSubscription and getOrgByProviderSubscription now require providerId as the first argument. All in-tree webhook callers pass the verified provider. A foreign provider cannot update, cancel or resolve another provider's reference. External consumers of those functions must adopt the signature when consuming this change. The existing globally unique reference constraint remains conservative: equal textual IDs from different providers cannot coexist yet; activation rejects the conflict instead of overwriting.

Period comparisons and serialized cancellation cover some delayed events. Full provider event ordering, complete payment fulfilment, source-specific catalog and dunning, and atomic webhook side effects remain separate. An activation event is not proof of payment; paid allowances still require their separate receipt. Terminal state reactivation through an explicit verified target needs the surrounding reconciliation policy. No claims of full lifecycle parity should follow from identity checks alone.

## Verification

Real disposable PostgreSQL tests cover concurrent referenced/unreferenced activation, foreign account/provider/customer conflicts, concurrent reference races, ambiguous and terminal history, explicit owned/foreign/missing targets, invalid periods, partial replay, provider-scoped update/cancellation and paid period-end cancellation. The old five activation query-mock tests were replaced by real DB tests; the remaining cancellation/update unit tests and webhook contracts still run. No real providers or imported customer records are used by these tests.

### Delayed billing events and account deletion

Activation, provider updates and reverse trial creation lock the same organization as local account deletion and check committed write fences after acquiring the lock. A sole blocked member or a team with every member blocked cannot regain access through a delayed callback. A team with another unfenced member retains normal billing behavior. Organization creation before the first membership remains supported. This check is separate from authentication, payment authorization and provider confirmation. A processor event that cannot be applied requires reconciliation. No provider is contacted by the guard.

A reverse trial checks existing active, trial and past due subscriptions in the same transaction as creation. Concurrent callbacks create only one trial. A cancellation event can still reduce access. No provider references are cleared by account cleanup.

### Delayed periods and cancellation, December 20

The subscription handler marks activations and updates as webhook events. On the locked subscription it rejects a backward period start, a shorter end without a newer start, invalid merged boundaries and changes to canceled, refunded, upgraded, expired or incomplete-expired history. A rejected event propagates to the caller for reconciliation before the ordinary token grant. A trusted direct service operation retains its existing ownership and reconciliation checks. A timestamp alone cannot resolve same-period plan or payment-status changes.

Updates return the organization actually locked. Cancellation reads and updates the same locked provider row in a transaction. Competing cancellations return one transition. The notification respects retained paid time and skips the immediate churn tag in that case. No new access, processor cancellation, payment evidence or ledger entry is inferred from cancellation. A crash between a committed change and the notification still requires delivery reconciliation.

For updates, payment failures and cancellations the handler forwards the available organization, local subscription and provider customer IDs. A contradiction with the locked provider row stops processing before a grant or notice. Without a unique owner there is no individual churn tag.

Stripe checks verified subscription updates against a fresh subscription read. The account, customer and environment must agree. A canceled snapshot from that read follows the same cancellation path as deletion. Subscription failures require a current past-due subscription whose latest invoice is the one that failed. Old attempts after recovery or replacement carry no mutation target. A failed term is compared under lock as evidence only and cannot advance the local paid dates. The provider read and database commit are separate, so simultaneous changes within the same term can still need reconciliation.

An abandoned Stripe session closes an unresolved, unpaid checkout silently. A verified asynchronous checkout failure can generate a checkout warning only on its first transition. Both paths bind the matching reference in the same user-fenced transaction. Already processed, credited, activated or settled rows do not change. A checkout failure is separate from a past-due recurring invoice.

### Activation evidence

Require the organization, plan, ordered term and consistent price and interval before observing a checkout. Only active or trial subscriptions can activate. Legacy annual NOWPayments callbacks may supply the term without a price. Unpaid Stripe checkout still waits for settlement. For paid recovery, validate the receipt and rolling policy before recording activation or a discount. Recheck the locked subscription and unique receipt when granting. A later receipt conflict still requires reconciliation.

For Stripe checkout and recovery, read the local revision immediately before retrieving the processor subscription. Compare it again under the activation lock. A new row, missing row or concurrent edit requires a fresh inspection. A stale event cannot create or modify membership, finalize a discount or grant an allowance. A checkout can already have an observed payment awaiting reconciliation. Do not treat it as fulfilled.
