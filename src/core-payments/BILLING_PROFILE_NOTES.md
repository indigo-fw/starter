# Billing-profile startup registration

2026-11-01: actual isolated Windows signup created a personal organization and owner membership but no billing profile. Startup's unnamed org.created hook was held in a separate module instance from the Next.js signup route. Three regression cases reproduce the cross-graph loss, template omission and unavailable retry.

registerBillingProfileLifecycle uses the existing stable named hook registry across server/Next bundles. Reinitialization replaces the same registration, and the unique organization insert preserves existing billing identity on replay. Source config and fresh-install template both register it. A storage failure is logged without customer names or raw SQL; existing hook delivery semantics remain unchanged and a later event can retry. This does not create a subscription, charge, grant, wallet or payment provider.

Current source/consumer/native and packaged verification is tracked in the consumer project's library follow-up. The first detached signup failure remains failed evidence. No auth hooks, Site/identity or age/region implementation was changed. Runtime qualification of this correction is still pending.

Native guest conversion is a separate SQL-only guard. The host calls user.guestConverted after the winning credential change and before committing its transaction. The payments module checks the native registration ID and sole owner in that transaction. It seeds only a missing billing profile, using the same display name default as ordinary signup. A profile still needs confirmed invoice details before use. Imported accounts, financial holds, wallet balances and subscription grants stay outside this event. Do not replay org.created or user.created for an existing guest.

## Customer invoice details

Both billingProfile procedures require a current registered browser session and one current owner or admin membership. The user fence, lifecycle, session selection, organization and role are checked inside the same transaction as the profile. Projects with financial holds supply authorizeBillingProfile using the borrowed transaction. Imported accounts require that policy. Reject customer taxExempt and vatId input and preserve both stored values on conflict. The optional store uses a populated VAT ID to decide reverse charge. Review previously populated IDs before enabling that feature. This API never grants an exemption. Stripe address synchronization remains best effort after commit and requires the provider to be enabled. Failures omit raw customer and provider details.

## Personal invoice defaults

Migration 0007 starts with no inferred links. Only the trusted signup emitter passes personalOwnerId to org.created. Guest conversion already supplies a verified registration and a borrowed transaction. An insert and its personal marker commit together. Existing rows, including imported data, are never adopted. Sharing, transferring, replacing or changing a membership retires the marker in the same transaction. Setting a company identifier, VAT ID or tax exemption also retires it, even after subsequent removal.

The named user.export guard locks the original sole membership, workspace, profile and registration and checks the project billing policy. It exports only contact defaults and dates. user.anonymize requires the committed erasure fence and deletes the editable profile with its marker. It runs after the user has been banned for erasure, so do not use the normal active-session check for this guard. Shared and unproven profiles require separate review. Issued invoices, processor data, orders, financial evidence and organization metadata have distinct owners and retention policies.
