# Financial account policies

## Contract

The account-policy.ts helpers emit typed module-owned guards through the existing runtime registry. Normal module startup installs the named billing-continuity policy after project dependencies. Registration performs no account read, payment or access activation. The default policy enforces durable collection holds; projects add their own financial-evidence guards. Unheld accounts retain normal behavior, and every configured handler's error propagates. Neither policy replaces ordinary ownership checks.

subscriptions.tokens.authorize receives organization ID, credit/debit/expire/refund operation and the active database transaction. All six public token mutation paths call it before their first financial write. The same transaction is supplied for nested savepoints. A policy may acquire a row lock on its evidence and retain it until commit. Lock policy evidence before wallet and lot locks; future reconciliation writers must follow compatible lock order. Read-only balance/history requests do not invoke this mutation guard.

subscriptions.checkout.authorize receives the resolved organization ID and checkout/portal operation, with an optional server-owned context containing BillingCheckoutKind and the exact borrowed transaction. Existing two-argument handlers remain compatible. Subscription checkout, explicit renewal, token-pack checkout and charge-capable billing portals invoke it before provider initialization/calls; checkout guards precede discount reservation. Pack routes identify both preflights as TOKEN_PACK and pass the server session userId. Reservation and resume also include the resolved actor for project policies that require personal ownership. A policy requiring an actor must reject missing evidence. These checks cover starting and reopening a checkout. Previously accepted payments still use the separate settlement and ledger guards. Subscription and pack reservation rerun all guards on their existing transaction before writing CREATING; private financial handlers must reuse the supplied transaction instead of opening a root connection.

Projects can supply isTokenPackPlanEligible for the billing view. A refusal hides the available pack methods and prevents a pending pack from advertising resume while keeping its payment status visible. It does not authorize checkout. Without that hook the default supports token-only sites and preserves existing behavior.

The default continuity policy refuses subscription checkout, renewal and charge-capable portals while any collection hold remains. One-time packs bypass only this recurring-collection policy, never independent financial, membership, provider or erasure checks. A pack context cannot bypass portal policy. Unavailable evidence fails rather than becoming an unheld account. Expiry, revocation and erasure do not release the collection hold. Staging refuses an already creating/pending/review membership checkout, while account serialization prevents a new reservation racing past a just-staged hold.

## Failure and recovery

A denied credit rolls back a monthly grant's claim with its wallet/ledger changes. The existing grantSubscriptionTokensForOrg wrapper logs a grant failure; the claim stays unset for future reconciliation/sweep. A held incoming payment may already have been taken externally. Never report it as refunded or failed merely because fulfillment was blocked. Preserve payment evidence and reconcile fulfillment through its original idempotency identity.

This does not cancel processor-hosted recurring agreements or revoke already-created checkout URLs. A later hold cannot undo an external authorization already in flight. New automatic-biller/provider integrations must apply the same policy before authorizing a charge and preserve durable claim/handoff semantics. Do not hold a database transaction open around a provider network call.

Verified cancellation event processing and local cancellation evidence recording do not run the new-charge guard. This is not a claim that a customer has a cancellation-only portal: the current full portal can also initiate charges and is blocked. A verified legacy cancellation path, existing portal/URL quiescence and exclusive processor handover remain activation prerequisites. Do not release a hold merely to expose a full portal, guess cancellation from access expiry or report a blocked fulfilment as a processor refund.

Direct SQL migration and synthetic seed code intentionally bypass application guards. They remain separately authorized and verified. No general-purpose operator bypass or force-credit endpoint is added.

## Verification

Real PostgreSQL tests exercise rejection of credit, debit, expiry, lot expiry and both exact refund paths, unchanged balances/ledger, unavailable policy evidence and missing-wallet protection. A grant test checks rollback of its period claim and safe subsequent credit after removing the synthetic hold. Router tests prove checkout, renewal, pack and portal rejection occurs before provider calls. Consumer migration-policy tests verify consistent, held, missing imported and new-account cases against actual restricted profile tables.

Current continuation adds actual admission versus staging races in both directions, unchanged independent holds on packs, exact preflight kind propagation and four occupied private caller slots with a root getter that throws. Signed local pack and subscription recovery suites retain all original assertions in independent synthetic databases. Exact current counts and cleanup are recorded in the consumer project docs/billing-continuity.md; packaged startup/real cancellation and handover remain separate.
