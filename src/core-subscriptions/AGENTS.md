# core-subscriptions — AGENTS.md

Subscription lifecycle — management, tokens, discounts, feature gates, dunning.

**Token functions live here:** `addTokens()`, `deductTokens()`, `expirePlanTokens()`,
`expireDueTokenLots()` — race-safe via per-org row lock (SELECT FOR UPDATE; lock order balance → lots).
Not in core. Balances have two buckets: `planBalance` (expiring, filled by subscription grants, spent
first) and `balance` (permanent: packs/bonuses/refunds). Totals everywhere = plan + purchased. Debits
record their `planUsed`/`purchasedUsed` split in the ledger. With `planTokenValidityMonths`, grants
become expiry lots (`saas_token_lots`), drained soonest-expiry-first, lazily expired on spend + daily
cron. Token ops accept `{ tx }` to compose into a caller's transaction (nested as savepoint).
`saas_subscriptions.interval` stores the billing interval at activation (period-length heuristic only
for legacy null rows).

## Billing modes

`config/billing.ts` (project) calls `setBillingConfig()` (`lib/billing-config.ts`) with one of:
`'subscription'` (plans only), `'subscription-tokens'` (plans + monthly grants via `plan.monthlyTokens`),
`'tokens'` (prepaid packs only — subscription checkout throws). Token packs, `signupBonusTokens`,
`resetBalanceOnGrant` (expire vs. rollover), and `yearlyTokenGrant` (`'monthly'` drip vs `'upfront'`
= monthlyTokens × 12 once per yearly period) live in the same config.

**Monthly grants** (`lib/token-grants.ts`): race-proof per `periodKey` (scheduled date anchored to
`currentPeriodStart`) via atomic compare-and-set on `saas_subscriptions.lastGrantPeriodKey` in the same
tx as the credit. Grants fill the plan bucket. Triggered by subscription webhooks (instant) + daily
`token-grants` cron in `server.ts` (keyset-paginated sweep: yearly-interval drip, missed webhooks).
**Token packs**: one-time Stripe checkout with `metadata.type='token_pack'`; the Stripe webhook route
branches to `handleTokenPackWebhookEvent()`.

**Project owns:** Plan definitions (`config/plans.ts`), billing mode + token packs (`config/billing.ts`), project parts of the customer billing page (`config/billing-slots.tsx`, typed by `components/billing-slots.ts`; do not edit the page for them), billing admin pages, `config/deps/subscriptions-deps.ts`.

## DI (`setSubscriptionsDeps()`)

`getPlans` / `getPlan` / `getPlanByProviderPriceId` / `getProviderPriceId`, `resolveOrgId`, `sendOrgNotification`, `enqueueTemplateEmail`, `broadcastEvent`.

## Cross-module

Only type imports from core-payments contracts (payment enums/interfaces and
purchase analytics). Payment provider/transaction access via DI.

## Wiring

1. Create `config/deps/subscriptions-deps.ts` → import in `server.ts`
2. Define plans in `config/plans.ts`, call `setPlanResolver()` for feature-gate
3. Routers/schema auto-registered via `indigo:sync`
4. Webhook routes stay in `app/api/webhooks/`

## Exact usage refunds

Migration 0019 adds balance planVersion and unique ledger reversesTransactionId. deductTokens accepts a server-side transactionId and records complete bucket/lot evidence. refundTokenDebit reverses that exact full debit under the organization balance lock, once, and atomically restores purchased tokens and still-valid plan tokens to their original buckets/lots. It never extends an expiry or resurrects a grant invalidated by expirePlanTokens. The plan version advances even when the current plan balance is zero because all tokens may be in flight.

Zero-credit reversals retain expired-plan evidence. Missing/foreign/mismatched/legacy incomplete receipts require reconciliation; never guess the split. A caller-composed transaction suppresses broadcasts until its caller commits. Generic addTokens remains a credit API, not a substitute for receipt-based usage refunds. Existing pre-0019 debits do not acquire retrospective lot evidence.

refundRecordedTokenDebit derives the amount from a matching original ledger receipt under the balance lock, checks bound operation metadata and prior reversal evidence, then uses the exact refund path. Missing, mismatched or incomplete evidence must remain unresolved; never infer a zero debit or credit an estimated amount. Its proof step is lib/recorded-debit.ts:readRecordedDebit, for hosts that show or reverse a charge in their own transaction. Lock the balance row first; it grants no permission.


## Financial account policies

Token mutations run the subscriptions.tokens.authorize guard inside their transaction, before wallet/lot/ledger changes. Checkout, renewal, pack and charge-capable portal routes run subscriptions.checkout.authorize before external side effects. Reservation repeats it with server-owned kind and exact borrowed tx; project handlers must reuse that tx. Startup installs the named continuity-hold policy; packs bypass only that policy, never independent financial review. Guards throw on unavailable or rejected evidence. Verified cancellation/evidence processing remains outside new-charge policy, but customer legacy cancellation and external URL quiescence are separate activation gates. See ACCOUNT_POLICY_NOTES.md.


## Billing intervals and grant snapshots

Quarterly is an explicit interval with optional priceQuarterly and providerPrices.quarterly. Missing prices are unavailable, never monthly-price fallbacks. Import stored period boundaries unchanged. Monthly grants remain monthly for quarterly plans; yearly upfront grants do not apply. Grant claims compare the captured subscription plan/status/interval/period/prior claim and reject expired terms using the DB clock. See BILLING_INTERVAL_NOTES.md.


## Subscription access

Finite observed access is separate from native paid subscriptions and grants. Its trusted APIs require the caller's transaction, current lifecycle/membership, exact reviewed evidence and explicit enablement. Collection holds outlive access expiry/revocation and erasure. Install the append-only finite-access schema and module guards before use; source/private runtime composition and verified biller handover are separate. Read FINITE_ACCESS_NOTES.md.

Use getEntitlementSubscription for authorization; billing getSubscription may return ineligible history. Access requires explicit current period/trial/grace evidence and excludes future or invalid periods. Stripe customer reuse must filter providerId. See SUBSCRIPTION_ACCESS_NOTES.md for eligibility, deterministic precedence and import limits.


## Rolling grants

Optional rollingTokenGrant uses elapsed-day account credit history and an organization NO KEY UPDATE lock before claim and credit. Imported history must be complete; missing evidence throws. Paid activation/renewal fulfilment must share account serialization and durable receipt identity before enabling this policy for a live provider. See ROLLING_GRANT_NOTES.md.


## Paid grant receipts

Migration 0026 binds each provider/payment reference to its subscription allowance and ledger credit. Use grantPaidSubscriptionTokens with verified payment evidence; receipt and credit are atomic. Rolling periodic grants require a fulfilled current-term receipt by default. Missing/conflicting evidence throws and must not fall back to a fresh grant. See PAYMENT_GRANT_NOTES.md.

## Subscription activation identity

Activation serializes per organization and rejects ambiguous unreferenced history or foreign provider/account/customer ownership. Use a verified explicit local subscriptionId to resolve legacy history; never choose an arbitrary prior row. Lifecycle update/cancel/provider lookup require providerId first. Paid receipts and provider event ordering remain separate concerns. See SUBSCRIPTION_ACTIVATION_NOTES.md.

Generic token/refund tests stay in this free module. Tests of the paid chat billing adapter and response recovery belong in core-chat/__tests__/token-billing-refund.db.test.ts; never import paid chat code into free subscription tests.


getPlanFeatures accepts an explicit borrowed transaction for current entitlement checks. Preserve the subscription eligibility rules, optional shared lock and caller client; never substitute a root connection while a caller transaction is held.


Paid subscription fulfilment must propagate grant failures to its webhook caller. Activation grants use the returned local subscription ID with provider scope; renewal grants use the provider-scoped reference. Never select an arbitrary active row for a verified payment. Customer payment/portal returns use /account/billing. See PAYMENT_FULFILMENT_NOTES.md.

Customer billing state uses the current entitlement selector, not display history. Every charge-capable portal requires the same current organization owner/admin check as checkout and token packs. Frontends use explicit provider capabilities and await mutation state/errors; availability reads do not replace mutation financial-policy guards. See CUSTOMER_BILLING_NOTES.md.

Charge-capable checkout, manual renewal, token packs and customer portals require an enabled selected provider and its configured capability before SDK initialization. Provider registration alone is not authorization. Callbacks and cancellation remain available for existing agreements. See CUSTOMER_BILLING_NOTES.md.

Subscription checkout/renewal uses a durable server-owned attempt and one unresolved checkout per organization. Return URLs are correlation only. Payment confirmation, current entitlement and committed allowance remain separate; see PENDING_CHECKOUT_NOTES.md.

Token-pack quotes are reserved before checkout and fulfil through stable verified provider/payment receipts, atomically with the purchased ledger. Refund replay cannot restore tokens or debit subscription allowance. See TOKEN_PACK_CHECKOUT_NOTES.md.

Billing admin checkout recovery requires verified processor ownership and original payment evidence; there is no arbitrary release/reset. The billing install template includes the same panel. See CHECKOUT_RECONCILIATION_NOTES.md.

Committed purchase readers use caller-authorized organization/provider/charge
selection and the caller's database client. Keep native credit and observed
refund checks separate from external settlement completeness. See
PURCHASE_EVIDENCE_NOTES.md before exposing or dispatching their output.

Optional checkout analytics resolve the original registered site server-side.
The reservation writes that origin through borrowed-transaction DI before any
provider call; failure rolls the reservation back. Current checkout ownership
and membership checks for later browser capture reuse the capture transaction.
See ../core-payments/PURCHASE_ATTRIBUTION_NOTES.md. Origins and return URLs are
never payment or consent evidence.
Checkout responses include the server reservation UUID. The optional browser
handoff may delay hosted-checkout navigation by at most one second and must
always navigate on analytics failure. It never creates, cancels or retries money.

Original subscription checkout payments use immutable owned links to verified
native grant receipts. Keep replay exact and never infer an original charge
from the current term. Correlated readers borrow the caller transaction and
require current actor/account access. Read CHECKOUT_PAYMENT_LINK_NOTES.md.

Optional checkout accounting binds tax and shipping to the same committed
native receipt. Conflicts permanently withhold analytics and preserve billing
replay. Read ../core-payments/GA4_PURCHASE_NOTES.md before extending it.

Keep ownerRevision outside the rendered email variables. Register subscriptions
on both the producer and the email worker. Recheck the brand, destination,
owner, term and reminder day on each attempt. Skip older jobs without a
revision. Cover stale delivery with worker and PostgreSQL regression tests.

For shared sites, set INDIGO_BILLING_SITE_ID to the registered billing site
on schedulers and workers. Leave it unset for single-site installations.
Use the owner's saved interface language and zone for billing email. Keep
the English variables available for existing custom templates.
