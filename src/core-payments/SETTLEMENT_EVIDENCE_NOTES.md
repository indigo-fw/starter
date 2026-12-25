# Read-only external settlement evidence matching

`lib/settlement-evidence.ts` is a pure bounded comparison helper. It registers no handler, provider, job or route and performs no I/O. It cannot authenticate a supplied processor export or authorize payment fulfilment, refunds, paid periods, access, grants or renewals. Every result carries those authority flags as false. Application/provider execution still uses its existing verified payment contracts.

Inputs are explicit local and external snapshots at one UTC cutoff. Join keys include provider, merchant account, live/test environment, reference kind and exact opaque reference. Never derive merchant scope from a display name, equate invoice/payment/intent/charge IDs by text, trim/case-fold identifiers or pair payments by equal amounts. Related external references are retained only for a separately reviewed adapter; this helper never follows aliases automatically.

Both local UUIDs and external scoped record identities must be unique. Duplicate local references or external references are held rather than merged or summed. External input is a per-payment snapshot, not an incremental event feed. Callers must normalize/deduplicate provider events using actual documented semantics before comparison. Ambiguous groups return counts and a nullable single reference rather than quadratic cross-match arrays.

Amounts are exact nonnegative decimal strings in already-normalized minor units, bounded to eighteen digits. Matching requires equal original currency and gross amount. Totals use BigInt and remain separated by currency. `netMinor` means matched gross minus matched recorded refunds; it excludes fees, tax, FX and disputed adjustments and is not a profit or payout report. Pending/failed matches contribute no paid totals. A settlement match remains evidence, never a new payment or allowance receipt.

A missing external record is unknown. Missing refund amounts are not zero. Zero-refund matches require explicit complete coverage at the requested cutoff and no reported dispute. Partial/unknown coverage, refund differences, refunds exceeding gross, any dispute state requiring interpretation, unknown settlement, changed source status and inconsistent timestamps stay under review. Do not add a chargeback to an already-refunded amount without independent evidence; the helper holds dispute cases instead.

UTC timestamps are validated calendar instants with up to six fractional digits and compared without discarding microseconds. Evidence before/after the requested cutoff is stale/future. An unknown local creation timezone can be represented by null and prevents a settled match; the caller must not guess UTC. Explicit aliases and timezone decisions belong to the reviewed integration, not automatic matcher inference.

Limits: 100,000 local and external rows each; bounded opaque values; at most twenty related references per external record. No secrets, raw gateway requests/responses or arbitrary metadata fields are accepted. Results include identifiers for the owning operator's private review, so public/user-facing callers must not expose the detailed result without their own ownership and data-minimization policy. Aggregate summaries are suitable for restrained operator logging. These limits and matches do not certify external data authenticity or completeness.

A known local payment creation after the requested cutoff is held for review even when the matching attempt is pending or failed. All timestamp comparisons retain microsecond precision.

Matched totals keep live and test observations separate within each currency. The separate refundDifferences summary counts only settled pairs where the refund amount is the sole disagreement. Each row gives the higher side, payment count and absolute difference in minor units. Never offset opposite differences. Additional review reasons exclude the pair and increment excludedRefundMismatches. Missing or ambiguous external observations have no comparable amount and remain in their own reason counts. All disagreements stay out of matched totals and remain on hold.

unresolvedExternal counts external rows with no local reference match, ambiguous
matches or a held local comparison, separately for test and live. A positive
refund observation can overlap with incomplete coverage, a dispute, stale
evidence and repeated references. Counts describe rows, never distinct charges.
No amount is summed from these rows. Inspect the protected evidence before any
financial decision. A held payment can also appear in refundDifferences.
