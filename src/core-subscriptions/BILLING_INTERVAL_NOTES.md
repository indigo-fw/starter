# Billing interval compatibility

## Explicit quarterly support

Payment/subscription interfaces and the runtime APIs accept monthly, quarterly and yearly. Quarterly has its own optional priceQuarterly in integer cents and providerPrices.quarterly. Omission means unavailable. Checkout and renewal reject unconfigured prices; renewal also checks the provider's allowed intervals. Stripe advertises quarterly support and selects its configured price ID. NOWPayments remains yearly-only.

getPlans exposes the optional quarterly price. Discount preview accepts an interval; the legacy omitted value remains yearly for existing callers. New clients must submit the chosen interval. Quarterly discount calculations use the full quarter price. MRR prefers the stored subscription interval and divides quarterly price by three; legacy null-interval rows retain provider-price fallback. These are configured-price estimates, not proof of provider settlement/refunds or currency conversion.

Stripe webhook conversion reads recurrence interval and count from the price. A month recurrence with count three is quarterly even when a trial or prorated first period lasts only a few days. The subscription handler uses a known price mapping, then explicit provider interval, then its existing legacy period-length fallback. Source imports must set interval directly and preserve recorded boundaries, rather than infer identity from date length.

An imported source may use 30/90/365-day terms. Existing dates must not be recomputed as calendar months. The generic target accepts explicit provider dates. Preserving cadence for future source renewals is still part of the private provider/biller migration, not solved by extending this enum.

## Grants and stale state

Quarterly subscriptions receive monthly grants under the existing monthlyTokens contract. yearlyTokenGrant upfront remains yearly-only. A grant returns without changes for inactive or expired snapshots. Its transactional claim additionally matches plan, status, interval, both period boundaries and the exact prior grant key, and checks the paid end against PostgreSQL UTC clock time. A cancellation, period replacement or newer claim invalidates stale work. Claim and token credit still commit or roll back together.

This does not migrate the grant policy of a source system, establish a source customer's last-grant watermark, or authorize a new grant during import. Financial policy guards remain in force. Preserve evidence and explicitly set the migration watermark before any live grant sweep.

## Scope and verification

Tests cover explicit quarter price and missing/invalid prices, discount preview, checkout and renewal rejection, stored-interval MRR, Stripe recurrence with a short first period, webhook date preservation, no yearly upfront grant for quarters, expired terms and stale cancellation/period/claim snapshots. Provider requests are mocked; no live compatibility or charge is claimed.

The stock marketing PricingToggle still offers monthly/yearly and no quarterly catalog has been configured in the consumer project yet. Brand pricing/frontends and real catalog/currency migration remain unfinished. No database schema migration is required because the existing interval column accommodates quarterly. UUID mapping is unchanged.

## Interval-specific discount eligibility

Discount records can use `planSpecificDiscounts` with a `kind` of
`plan-intervals-v1` and a `plans` map from plan IDs to their allowed
`monthly`, `quarterly` and `yearly` definitions. This form requires an exact
plan and interval and never uses the global discount as a fallback. Existing
plan-wide records retain their default behavior. Checkout rechecks the same
quoted terms and per-account limit under a lock before recording the application.
Scoped limits count redeemed records and unexpired pending applications.
The interval-free active
discount read omits scoped records because a usage row alone does not prove
the selected interval. Migrated usage, trial and renewal evidence have
separate activation gates.

Finalizing a usage claims its unsettled row and increments the code counter
in one transaction. A duplicate callback cannot change the stored settlement
reference or increment the counter again. The cap still limits the completed
count.

For all three offer formats, checkout also reserves global capacity before the
provider call. It locks the code, counts completed redemptions and unsettled
checkout reservations, and writes the usage and its checkout link in one
transaction. A checkout in review still holds capacity after the application's
countdown, and customer removal cannot release that hold. Verified failure
releases capacity. Later contradictory acceptance requires review. Settlement
checks the checkout link and verified acceptance before claiming the usage.
An ordinary checkout reservation is excluded from active application reads. Historical unbound applications retain their previous expiry handling. Install the checkout-reservation migration before running these queries.

Imported completed uses may have no native payment reference. Their used
date still counts toward scoped per-account eligibility. Checkout erasure
scrubs the usage owner while retaining the historical use and the global
counter. Archived payment references stay in the migration journal.


## Editing and settlement

Only creation supplies default fields. Partial edits preserve unsubmitted activation, price, interval scope, validity dates and limits. Explicit null clears a nullable field. The global limit cannot fall below completed uses plus outstanding checkout reservations. If an inconsistent cap would prevent a counter increment, settlement rolls back the usage claim and signals a conflict for review. A corrected retry can claim it once. Existing data is never rewritten by this guard.

The local merchant has an explicit allowFixedFirstCharges test option. It requires the exact price, checkout, owner, usage and code references, and a matching interval price. It reuses the recorded settlement time on replay. A failed or refunded synthetic event is supported only for packs. Subscription events with these outcomes are rejected without changing the transaction. No real merchant or migrated code is enabled.

Staff list, get, create and update return a revision for the stored terms, counters and timestamps. Send that value as expectedRevision on the next update or deletion. A stale copy requires a fresh read and review. Reservations and managed status still have independent checks under the row lock. Activation validates the combined rule after partial updates. Staff can always disable a malformed native offer. Duplicate code races return a conflict.

Staff can create fixed first prices in cents for specific plans and periods. A blank period is excluded. Creating an interval code, changing its scope or reactivating it requires the current server catalogue revision. Recheck positive prices below list and reject unknown periods. A code cannot switch between unrestricted and interval-only eligibility on edit. Existing mixed, unsupported and missing-plan rows can be disabled without rewriting prices. Managed codes remain read-only. Staff catalogue options reflect configured prices and do not imply that a processor is enabled.
