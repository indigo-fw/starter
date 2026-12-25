# core-affiliates — AGENTS.md

Referral tracking, marketing attribution, and affiliate management.

**Project owns:** Admin pages, account page, `AffiliateOverview` widget, `config/deps/affiliates-deps.ts`.

## DI (`setAffiliatesDeps()`)

Register server readers once per deployment process. Startup and route bundles share the same registry. Never put request, session or customer data in it.

- `acquisitionReceipts` supplies optional SQL for a verified native checkout report. Return one row per charge as user_id, currency, amount_cents, paid_at and state (paid, refunded or held). The deprecated paymentTransactionsTable alone does not establish a buyer. Never use the report for payouts.
- `getRevenueByUsers` — reserved for future use

## Wiring

1. Create `config/deps/affiliates-deps.ts` → import in `server.ts`
2. Routers auto-registered via `indigo:sync`
3. Use `AttributionCapture` in public layout
4. Call `captureAttribution()` from auth, `recordConversion()` / `recordRefund()` from payment webhooks (or emit the `payment.conversion` / `payment.refund` hooks with the same `referenceId`)

**Cross-module:** optional dep on core-payments (via injected table ref).

## Optional member invites

Register registerMemberInvites even when disabled (null rules) so export and erasure
remain available. Supply an availability callback to check request scope and deployment
flags on each operation. Invite codes, claims and promotional access are database-wide.
Do not enable them on deployments that require site-specific attribution. Native accounts only. MemberInvites creates and rotates random links.
AttributionCapture preserves the post-consent invite until registration. Before the
first claim it binds the cookie to the member using an invite-specific digest.
Bind paid and campaign retries to the sanitized first touch and owner before sending them. A different login for the same account can retry. Another account must discard the cookie. Legacy unbound cookies bind on the first attempt after upgrade. Keep digests out of requests and exports. This is a browser retry guard only. Keep the server ownership and eligibility checks. An acquisition
wins once. Partner parameters take priority. One exception: until one hour after registration a
partner link or an invitation replaces a visit that names neither (lib/organic-touch.ts). It never
replaces another partner or invitation. Never create an affiliate for a member invite.
Reconcile via reconcileInvites using verified payments, single-owner billing accounts
and an atomic wallet adapter. Never trust a checkout success URL, provider subscription ID,
or a client-supplied amount. Promotional access is separate from billing. Recheck the native registration,
one-hour claim window and matching member-invite first touch before settlement.
Missing attribution or competing partner evidence puts the claim on hold.

## Partner settlement

First-touch attribution and signup share a transaction. Native guests may carry attribution into registration. Never award an anonymous or imported identity a new conversion. The first qualifying sale alone consumes a referral. Use a provider-scoped, immutable payment reference and verified integer cents. Refund callbacks carry the cumulative amount for that same payment. A prior refund is reserved until purchase, and a later adjustment records only the difference at the original rate. Event writes and totals commit together. Never expose payment metadata to a partner or treat these totals as proof a payout is due. Hooks are best effort and still need authoritative reconciliation before live use.

Acquisition cookies keep bounded campaign parameters, external origin and the public entry segment only. Sanitize old cookies and server submissions too. Apply the staff campaign privacy filter to UTM values at capture and export, before truncating them. Keep valid fields independently. Never retain arbitrary query strings, resource IDs, callback tokens or referrer paths in marketing extras. A numeric offer_id belongs only to its matching click_id. Discard the offer on duplicate click or offer parameters, malformed clicks or a competing ref, fpr or binomid key, including older cookies and exported rows. Treat it as untrusted campaign metadata. It grants no referral, commission or payout.
For hooks without exact, trusted payment identifiers, call reconcilePartner with an authoritative transaction-aware receipt reader. Do not book a commission on an estimated plan price.

## Staff commission review

Set commissionReview in the affiliate dependencies only for single-site implementations with a trusted USD receipt reader. The billing browser can compare one page of referrals at a time with the original first-touch code, native receipt, original rate and refund journal in one repeatable snapshot. The partner-wide counter check is separate. A match does not establish an amount payable. Never disburse or create payment records here. Unavailable evidence stays on hold.

### Member invite checks

Customer partner reads and enrollment, invite overview, link creation, rotation and signup claims require the displayed owner and a direct browser session. Reject staff impersonation, bearer and API key requests. Verify it against the current session on every call. Keep cached results and confirmations scoped to that owner. Recheck availability before returning a link, including a retry of an existing code. Recheck the session after partner or invite writes inside the same transaction so late expiry rolls back the change.

Wait for the current browser's staff list read before displaying cached partners or opening reports. Clear open reports on session change. Hide paused reads and cached report details until refreshed. Never queue a rate or status edit for automatic replay on reconnect.

Supply inviteReview only with transaction-bound account and first-payment readers. Staff with billing access can inspect ten claims on demand, excluding their own. The case reference is the first 16 hex digits of SHA-256 over `invite-review:` followed by the registration UUID. The view omits customer identifiers, amounts and payment references. It checks attribution, ownership and qualifying receipts, including refunded and reversed records. It does not certify wallet postings, calculate a payout or change balances. A refunded case can require recording even before any reward is issued.

### Acquisition reporting

The staff report opts into current native guest counts. Existing callers omit includeGuests and retain registration-only results. A guest is an attributed account without a registration, never a page view. Only native registrations can contribute charges or enter the buyer conversion denominator. No signups means no rate. Group referrers by stored origin and entry pages by sanitized public segment only. Skip missing, private or malformed values. The staff list and filters use the same campaign labels. Group network offers only by a positive decimal string with a bounded click and no overlapping referrer code, FPR or Binom identifier. This is a reported label, never a verified conversion. Never expose raw extra fields, infer untracked visits, add new tracking or use this report for settlement.

The optional splitByEntry groups a channel by sanitized entry page. Keep missing or rejected entry paths in the null bucket so channel totals still reconcile. Never match charges across different pages of the same channel. The landing_page dimension by itself omits unavailable paths.

Use a named attribution.capture handler across server bundles. Pass its server-supplied third argument as browser to captureAttribution. Verify the current session inside the transaction before capturing and after reserving a referral. Never take that argument from the submitted campaign. The browser route awaits the required write and only acknowledges success after it returns. A duplicate first touch is safe. Missing handlers and temporary failures must not clear the pending cookie. Check current marketing consent before each attempt and match the rendered account before storing a touch or claiming an invite. No tracking before consent. Both browser mutations require the rendered owner, a direct browser session and one current marketing consent cookie on the request. The cookie expresses a preference only. Keep the server check in core/lib/consent/storage.ts aligned with ConsentProvider when customizing the cookie name, lifetime, categories or policy. Allow five minutes of client clock skew. Partner enrollment, invite creation, billing and settlement do not depend on this preference.

### Partner accounts and privacy

Register registerAcquisitionPrivacy(db) with the server dependencies even if member invites are disabled. The user.export hook returns the account's own sanitized acquisition, inbound status and partner totals. The user.anonymize hook requires the account write fence, removes the marketing row and suspends an active partner. Keep financial ownership keys, codes and journals for delayed adjustments. Do not reuse the code or treat missing acquisition evidence as proof of a sale.

Only registered native accounts can enroll. Credit applies to the first eligible purchase per referral. Never promise recurring commissions. Bind the browser to the displayed owner and hide inactive links. Partner administration uses the same live single-site billing authorization as receipt review. Scope list, detail and dashboard queries to unfenced partners. Keep customer names, email, referred IDs and payment metadata out of the results. Require browserId from the displayed list or detail and either expectedStatus or expectedCommissionPercent on each edit. Show the previous and proposed commission rates before saving. A change to the staff session or displayed partner record cancels an open editor. Refresh on conflict. Never recalculate past purchase events at the new rate. Insert the enrollment, rate or status audit entry inside the same transaction before the final access check. If the audit write fails, roll back the mutation.

Deployments with conditional partner settlement supply partnerProgramEnabled and pass the same decision to captureAttribution as allowReferral. Pausing keeps consented acquisition data but must not enroll a new partner, show a share link or reserve a new commission. Never let a staff member set their own status or rate.
