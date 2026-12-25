# Returning-customer billing actions

Module SQL 0008 adds optional cancellation feedback to the local decision
journal. Install it before enabling local membership changes. A member can
cancel without giving a reason. Only the cancellation of a current term
accepts a reason and up to 2,000 characters. The server compares normalized
feedback on replay, exports it only to its owner and clears both fields on
erasure. No notes go to payment providers or general membership history.
Failed renewals and imported agreements retain their direct cancellation paths.

2026-11-01: the customer checkout form used the display-history plan ID, so an expired membership could hide checkout. Manage Billing always requested Stripe, and the portal mutation lacked the owner/admin guard already used by checkout and packs. Pack controls ignored one-time processor support and did not handle rejected promises.

getCustomerBillingState now resolves the current organization membership and actual entitlement separately from retained billing history. Owners/admins can start a membership when no current paid entitlement exists; ordinary members retain read access but receive no billing actions. A portal is offered only for the retained provider with a customer reference and an explicit supportsCustomerPortal capability. Token-pack methods require enabled one-time purchase support. No provider SDK is initialized by the availability query.

Availability is advisory: every mutation still performs its current account, owner/admin and financial-policy checks. Portal authorization now runs before provider initialization. This does not change provider cancellation, renewal agreement ownership or financial-hold policy. The customer page uses server-selected provider IDs, disables competing pending actions and renders portal/pack errors without an unhandled promise. Old billing-history reads remain compatible. Current source/native/browser evidence and remaining release/migration gates belong to the consuming project.

Customer subscription, wallet and ledger reads also require a current membership. A retained activeOrganizationId alone is not authority after membership revocation; ordinary current members may still read their shared account. No foreign account evidence is read before this check.

A persisted free-tier row does not block the first paid checkout. SubscribeOrTokens uses the same paid-entitlement state, preserves paid cancelled-at-end access, and sends signed-in customers directly to /account/billing. Disabled payment methods are explained with no enabled purchase action.

Disabled-provider direct API selection is refused for checkout, manual renewal, token packs and charge-capable portals, even if another provider is enabled or a cached SDK remains registered. The selected configuration must be unique, enabled and declare the requested pack/portal capability and billing interval. SDK identity and enabled state are checked, and configuration is rechecked after asynchronous initialization. Membership and financial policies run before initialization; provider callback/cancellation/evidence paths are unchanged so existing paid events can still reconcile after new purchases are disabled. This adds no merchant activation or historical migration.

Current checkout recovery and separate payment/entitlement/allowance observations are specified in PENDING_CHECKOUT_NOTES.md. Apply its additive schema migration before running the new state reader.

### Local agreement choices

Module SQL 0005 and the optional installLocalMembershipDecisions policy support agreements that no processor renews by itself: those whose provider is listed in lib/app-renewed.ts, and local-test simulations. Renewals of the former run in lib/app-renewals.ts and use the last decision for their price and interval. The settleLocalRenewal harness below is for tests and refuses production. Cancellation records cancelAtPeriodEnd, retaining current coverage. Past-due or unpaid records can cancel without an offer. Resume and changes require an eligible active term and financial policies. The price and interval apply to the next simulated cycle. The server verifies the first checkout, payer and active payment grant. Account ownership and term quotes are locked and rechecked. Bonus and next-cycle discount are mutually exclusive per account. An optional offerUsed check in the policy withholds both from an account that took an offer in an earlier application. An active unused discount suppresses changes that could replace it. The module does not contact a processor or alter imported agreements.

The trusted settleLocalRenewal harness accepts a synthetic payment only against the last stored decision on an uncanceled local-test agreement. It requires the exact amount, currency, interval price and due window. Period transition, paid receipt, one monthly allowance, grant key and undiscounted next price commit together. The original checkout, user, organization and financial guards remain required. No runtime scheduler or customer procedure can supply this payment. Rolling, expiry-lot, yearly-upfront and reset configurations are deliberately refused.

Before the current paid period expires, an eligible canceled member can explicitly resume at the quoted discount for one renewal. This atomic decision consumes the same account-wide incentive as the cancellation bonus or discount. A previous incentive suppresses a second offer. A changed price, expired coverage, pending checkout or payment hold disables resumption, leaving cancellation available. There is no implicit renewal, expired-plan checkout or live processor action.

### Confirmed failed renewals in a local rehearsal

Membership SQL 0006 records confirmed failures against the last decision
and its predecessor under the same owner and subscription locks as settlement.
The test harness is the only caller. It cannot initiate a payment. Do not feed
unconfirmed outcomes, legacy agreements or live callbacks to it. The generic
expiry job skips local-test rows. Conditional expiry updates suppress stale
notifications when another process has already renewed or changed the record.

The first three counted declines schedule calendar delays of 1, 3 and 7 days for
soft failures or 1, 3 and 5 for permanent failures. Use the supplied preferred UTC
hour. Outages wait four hours and do not advance the count. The third counted
failure removes access, the fourth stops retries and a revoked mandate stops
immediately. A retry after suspension can restore access once. The new term
starts at the previous paid end. A failure grants at most through six hours after
the scheduled attempt and never beyond the 23-day backstop. This explicit local
deadline limits orphaned retries. A stale attempt more than one day late needs
review. Cancellation blocks the pending retry and caps an existing grace window
at six hours from the original end without reviving access. The customer view
hides offers and end-date promises during recovery. The journal stores no card
or raw gateway text and account export follows the owning decision.

## Customer wallet history

Billing uses the newer successful balance observation from the checkout poll and the separate wallet query. An org socket event triggers a fresh authorized read. It never sets an amount directly. Foreground, reconnect and a visible minute interval recover missed updates. Customer history uses the selected account's owner or admin membership, optional project reconciliation checks and a strict same-account before cursor. It reads eleven rows to display ten. Ordering retains database timestamp precision and a stable ID tie-break. History contains no free text, payment references or operation metadata. This is a token ledger, not proof of an external charge or cash refund.

A stored checkout URL is private. The billing query returns a canResume hint and a null checkoutUrl for compatibility. Only resumeCheckout can return the pending URL to its original buyer, with a current browser session, owner/admin role, enabled provider and transaction-scoped charge guards. Never start a second payment from that action. A verified outcome arriving during creation sends the browser to the billing page instead of returning the processor URL. External destinations require HTTPS. Already issued merchant links must still be quiesced externally before handover.

Initial checkout and renewal responses also use the resume check after merchant creation. A session that switched organizations cannot release the old link. A new charge hold leaves the reservation intact. Pack checkout still uses independent pack policy. Portal links require the same browser and destination checks and a current provider after creation.

The billing page rejects mismatched wallet and billing account IDs. Pass the displayed billing account ID as the required account input to createPortalSession. This only checks for a stale selection. It cannot select the organization. Portal creation is limited to the currently displayed provider's retained customer, including a canceled term. Check the browser, organization, subscription and financial policy before and after the provider request. A shared cross-organization customer ID, a stale mapping or missing processor ownership metadata requires review. Stripe portal creation never provisions a new customer. It reads the retained customer and Stripe ownership metadata again after creating the session. Withhold the URL if the adapter was replaced or lost portal support. Return a generic portal failure for merchant exceptions and keep factor challenges distinct. Billing and checkout resume reject duplicate membership rows, even when both grant the same role. The user manages cards on the processor site. Actual hosted controls and challenge completion still require merchant-side verification.

## Customer checkout history

The optional panel on the billing page lists six native attempts per page for the original buyer in their selected account. The same browser, role, lifecycle, reconciliation and PostgreSQL snapshot checks cover wallet history. The cursor is an owned checkout ID. Only the matching native purchase or completed pack refund evidence can supply the original amount. Failure to validate proof cannot release private data. This list omits processor credentials, freeform data, renewals without a checkout and migrated history. It cannot certify external settlement or provide tax invoices.

### Local membership activity

The billing page can separately load six simulated membership changes at a time for the sole native owner. The route requires the local decision policy, a current browser session and the original checkout grant. Settlement amounts must match the preceding quote, interval, term, latest retry, event digest and wallet grant. The regular next price can differ from the paid price. Count failed attempts separately and omit outages. Recheck after changes and drop stale results on errors. Never expose payment references or use this as a provider invoice or a legacy history.

### Reviewed discounts

A checkout may carry an expected discount UUID and first price. Replacing the code with one of equal value must still fail when that UUID differs. The optional project authorization hook runs with the selected code locked in the same transaction, before removing another usage, consuming capacity or contacting the provider. It also covers standalone applications. A hook denial leaves the prior usage untouched. Do not apply a fresh eligibility test to finalization of an already accepted payment.

The admin screen hides edits and deletion for project-managed codes. Server checks cover creation under reserved names, renames, edits and deletion. Deletion holds a code lock and requires zero counted uses and no usage records, including reservations, expired and removed applications. Deactivate an ordinary used code to stop new applications while preserving its history.

### Payment questions

When core-support is installed, PaymentHelp opens the localized customer form
with the fixed payment topic. Keep provider IDs, checkout references and draft
text out of the URL. The form asks for an explanation before explicit submission.
A ticket is customer correspondence and cannot establish payment, access or refunds.

The hosted billing portal uses the installed recent-session policy before creating a provider session and again before releasing its URL. The check borrows the same transaction as the retained customer and membership checks. A remembered browser alone cannot manage payment methods. After successful verification the customer must explicitly open Manage Billing again. Read-only billing history and ordinary checkout are unchanged.

## Optional saved cards

A portal provider can opt in to a masked card list with supportsStoredPaymentMethods and listPaymentMethods(orgId, customerId). Stripe requires explicit STRIPE_SHOW_SAVED_CARDS=true in addition to the configured merchant and portal. The default is off. Implementations must verify the retained merchant customer and return only cards eligible for redisplay, without provider identifiers. The app validates the strict masked response again. For Stripe the customer invoice default can differ from a subscription override. No assumption about a renewal instrument follows from the label.

Both portal and card reads recheck the project wallet history policy when supplied. Browser-only listSavedCards checks the selected account, the exact retained customer, the current adapter, the membership and recent factor proof before returning any result. Only the first 20 eligible cards are requested. The billing page loads on demand. A void mutation forwards current authentication failures to the site verification handler without caching card data or retrying after verification. The page clears on page hide, account change or after one minute, and leaves changes to Manage Billing. Test hosted add, default, removal and challenges separately with an approved merchant.

### Discount reporting

Both staff lists use the checkout scope parser. Interval terms list only the configured plans and periods. A global amount is denominated in each applicable plan currency. Never label it as a particular currency. Legacy plan overrides precede the fallback. The default editor preserves legacy plan overrides. A separate mode sets fixed first charges on explicitly selected plan intervals. Missing or unsupported interval terms remain read-only. Externally managed discounts remain read-only. Count pending checkout reservations in the database with the existing code lock held. Do not fetch one row per free slot.

Checkout reserves capacity for ordinary and plan-wide offers as well as interval-specific offers. A checkout-linked usage never appears as a detachable active code. A verified failure releases its slot. Preserve historical unbound usage checks. Only explicit interval-specific fixed first prices opt into the separate first-charge receipt contract. Invalid stored rules or prices above the selected interval price cannot produce a quote.

### Imported renewal cancellation

Send the account ID and cancellation browser ID from the same billing-state response with the request UUID. The browser ID is a session row identifier, never the session token. The route requires an authenticated browser, rejects impersonation and mismatched account or session IDs, and excludes MCP. The reservation transaction checks current membership and session validity before commit. No provider call holds these locks. A changed browser can explicitly check the same durable intent after reloading. The UI refreshes after success or failure, never retries automatically, and discards local mutation state on scope change. Confirmation never releases the collection hold. The separate internal operator path still requires the existing ownership and evidence checks.

### Manual wallet adjustments

The two staff adjustment mutations require a v4 request UUID, displayed browser ID and the expectedRevision from billing.reviewWallet. Staff enter an exact organization UUID. Review shows the organization name and ID, recorded permanent and plan balances and the five latest manual entries. The permanent credit and plan-first debit UI requires a reason and a separate confirmation. New writes reject any change to the owner, membership, account name or balance revision. A known receipt still requires an exact replay. After an interrupted response check the original request UUID against recent adjustments or the audit before starting a new operation. Same-tab recovery stores only the request UUID under an opaque session and account scope. Look up the same organization after a reload. Recovery requires matching staff audit, amount, current owner and membership plus the ledger. A missing match is unresolved, never an instruction to resend. Storage may be disabled or cleared, so retain the request UUID for manual review. Neither the reason nor customer identity goes into browser storage. No customer-facing balance or payment action invokes them. They require a single-site staff session with current billing permission and an organization with an active owner. The project wallet history check applies where installed. Staff reasons never become token categories. Both the wallet entry and the actor audit must commit, or the transaction rolls back. The ledger ID identifies the original result. Reusing an ID for changed terms, another account, another actor or another operation is a conflict. An exact replay still checks current access and policy and returns the original balance without sending another broadcast. No new automatic credit or refund behavior is enabled.

### Staff subscription tables

Staff search now matches a literal case-insensitive substring in the organization name across the whole result set. Both tables page after filtering and order equal timestamps by subscription ID. The churn tabs count the same date and search window independently of the selected status. Each response checks current single-site billing staff access and reads counts and rows from one repeatable-read transaction. The browser hides stale rows and search inputs after a failed read.

### Billing summary scope

Current active counts, plan distribution and monthly plan value use the same active status filter. The payment date range applies to successful transaction totals and recent payments. The subscription table separately filters by creation time, and churn rows by update time. Only aggregates enter the two-minute summary cache. Load buyer names and payment rows separately for each authorized browser. Both the summary and revenue series check current single-site billing staff access before reading and before returning. The revenue figures do not reconcile refunds outside this app.

The legacy dashboard percentage divides recently updated canceled rows by all subscription records. It cannot measure losses among subscribers active at the start of the period. Retain the API field for compatibility and omit it from the UI. Show the underlying status counts and distinguish last update from creation. An unpaid record alone does not establish a lost subscriber. The organization screen is membership-scoped and ignores the former org parameter. Show the authorized account ID inline without navigating staff to their own organizations.

### Discount administration

Read the list and price catalogue with the same billing browser. Both return a browserId. The list returns codes alongside it. Mutations require the displayed browserId in addition to the applicable code and catalogue revisions. The editor discards drafts and confirmations on mixed sessions or access loss. The billing summary table, code details, usage and catalogue all require a current staff browser. A transaction checks authority before and after each operation. API keys, impersonation, MCP and ambiguous site scope are excluded.

### UTC billing windows

Input boundaries are inclusive UTC instants with up to six fractional digits. The dashboard sends 23:59:59.999999Z for the final day. Keep these values as bound timestamp parameters through payment totals, chart, recent payments, subscription creation and status updates. JavaScript Date would lose the final 999 microseconds. Inverted ranges are rejected instead of displaying a zero. The dashboard shows an error until the range is corrected.

### Catalogue changes while the checkout form is open

The first render captures the plan, processor, interval, amount, currency and renewal mode. Refreshing a catalogue cannot replace a missing selection with another product or switch a one-time payment to recurring. A price, currency or renewal change requires selecting a period again. An explicit provider change can still select a supported period. Server ownership, catalogue and quote checks remain mandatory for the browser checkout. Invalid currencies and unsupported cent amounts are excluded from the form.

### Token pack catalogue and processor changes

Use only unambiguous pack IDs, positive integer cents and token counts within PostgreSQL integer range, and currencies supported by the two-decimal checkout. The catalogue excludes both copies of a duplicate ID. Checkout reads the current catalogue again before reservation. Existing receipt-backed purchases use their reserved terms. An untracked historical purchase with no unique matching offer still needs reconciliation.

The payment selector shows even a single eligible method. It keeps the original selection through a catalogue reorder and requires an explicit choice after removal or a price, currency or token benefit change. The account page owns eligibility and navigation. The shared checkout holds the selection for one billing account.

### Customer summary reads

The billing state, subscription summary and token balance procedures check the current database session, user and organization membership before and after loading. They require a browser session and are excluded from MCP. The summary still allows ordinary members to read the account without management rights. The subscription response excludes processor IDs, grant markers and internal timestamps. Custom clients needing merchant data must use the authorized operator workflow.

### History controls

Account changes close checkout, renewal and wallet history and discard their page cursors. The checkout and renewal sections can be open together. Removing renewal access must unmount its activity while leaving permitted checkout rows alone. A denied refresh hides the previous rows. Use a separate account key at the panel boundary instead of reusing a sibling key.

### Balance badges

Both header and admin badges wait for a successful current read. Stale cache and authorization failures cannot populate the badge. A wallet socket event only requests a fresh server read for the matching organization. Reconnection, focus and a browser-only interval also refresh the amount. The public membership control remounts on account changes.

Personal discount procedures require a current browser and organization membership. Validation, application, removal and expiration cleanup use the same transaction as the user write fence and session checks. The code remains personal. Checkout reservations and finalization keep their own rules.

The optional local renewal simulator verifies the current browser in the owner transaction. Its quotes include the session ID in the digest, so another login must review new terms. A freshly mounted panel waits for the server before displaying renewal choices. This does not enable merchant renewals.

### Renewals charged by the application

`lib/app-renewals.ts` renews memberships whose provider implements `RenewalProvider`. It runs hourly with dunning and only where `IS_PRIMARY_BILLER=true`. The charge ID follows from the membership and its term, so a rerun or a second worker finds the first attempt. An unknown outcome is looked up at the gateway and never charged again. A failed or suspended renewal, and a member without a usable card, get one template email each through the normal queue.

### Memberships taken over from another application

`lib/opening-terms.ts` records the last term another application was paid for. `assertPaidTerm` accepts it in place of a local receipt until the first local renewal. A member without a usable card keeps the paid days, may buy a new membership (`subscription.replaceable`) and is asked by email to add a card.

### Trial codes

A `trial` rule sells a short first term at `trialPriceCents` with `trialTokens` and then renews at the regular price. A `free_trial` rule needs no payment: `billing.startFreeTrial` opens it once per code and member, only without a current membership, and it ends by itself.
