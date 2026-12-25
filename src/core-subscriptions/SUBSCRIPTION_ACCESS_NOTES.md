# Subscription access and billing history

Implemented 2026-10-21 in lib/subscription-access.ts.

Authorization uses getEntitlementSubscription. getPlanFeatures calls it, then resolves the configured plan; missing subscriptions or unknown plans receive free features. Database failures propagate rather than being mistaken for a free or paid entitlement.

Billing display uses getSubscription/getBillingSubscription: eligible current rows take precedence, then the latest historical or future record. This history fallback is not an authorization result. An optional provider filter prevents customer IDs from a different processor being reused; the project's Stripe wiring specifies stripe.

## Eligibility

All eligible rows have an effective start at or before the evaluation time. currentPeriodStart takes precedence over createdAt. A present period end must be later than that start.

- active and past_due require a future paid-period end or an explicit future gracePeriodEndsAt. Status alone never grants indefinite access.
- trialing uses the earlier known trialEnd/currentPeriodEnd. At least one deadline must exist and be in the future.
- canceled retains access only with cancelAtPeriodEnd and a future paid-period end. Grace does not extend cancellation.
- Other states, future starts, nonpositive periods and elapsed deadlines do not grant access.

Starts are inclusive and ends exclusive. Checks use UTC timestamp values and do not depend on a dunning or trial-expiration cron having run. No grace duration is invented. Legacy rows without reliable boundaries require reconciliation before activation.

If eligible rows overlap, the latest effective period start wins, then updatedAt, createdAt and finally id for exact ties. This is a deterministic projection, not plan stacking or a paid-tier ranking rule. Importers should reconcile conflicting current subscriptions explicitly. Filtering happens in PostgreSQL before LIMIT 1, so a large history cannot hide the current entitlement.

## Boundaries and verification

No schema migration, charge, token grant or subscription mutation is performed by these selectors. Financial policy, grant claims, provider lifecycle handling and import/renewal ownership remain separate checks. In particular, provider activation without a provider subscription ID still requires review before importing arbitrary history for that provider.

Real PostgreSQL tests cover status/deadline boundaries, explicit grace, malformed periods, more than a thousand ineligible records, organization/provider isolation, deterministic ordering, history fallback, and real feature-gate behavior. Unit tests verify the feature resolver consumes the entitlement lookup, including a valid paid period-end cancellation.


Financial callers may pass {tx, lock:true} to getEntitlementSubscription so the selected subscription row stays shared-locked through their caller transaction. Ordinary reads keep their existing API and behavior. assertSubscriptionPeriodPaymentGrant additionally verifies explicit stored term boundaries, matching provider/account/subscription/plan/interval/period, non-future verified payment and its atomic allowance ledger evidence. It proves the period receipt only, never access eligibility by itself; callers must first authorize and lock the current subscription. Trials or unverified active status must not become monetary unlock evidence. Real PostgreSQL tests cover concurrent cancellation, absent/foreign/future receipts and missing credit evidence.

Current-term reward payment verification compares receipt boundaries with the locked subscription's native PostgreSQL columns. JavaScript snapshots are checked at millisecond precision, while receipt-to-subscription equality retains every microsecond. A stale snapshot or a receipt differing by one microsecond remains rejected.

### Expiring reminders

One scheduler run can claim up to 200 subscriptions. The reader pages by exact PostgreSQL term end and subscription ID. A deferred timezone, a concurrent renewal or another scheduler's claim does not use a slot. The next run starts at the beginning so a deferred owner can receive the reminder once local hours allow it. The audit claim records a scheduling decision. It does not confirm delivery.
