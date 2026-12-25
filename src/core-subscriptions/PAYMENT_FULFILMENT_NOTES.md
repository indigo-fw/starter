# Paid subscription fulfilment

2026-11-01: the private native purchase journey reproduced three failures: customer checkout returning to admin billing, HTTP200 after a failed token-credit transaction, and an expired historical subscription suppressing a newly paid grant.

Customer checkout, renewal and portal returns now use the existing /account/billing surface. Paid grant failures propagate so the provider route can release its event claim and return a retryable failure. The daily sweep still isolates per-account errors. Activation supplies its returned local subscription ID and provider; update/renewal supplies the verified provider reference. The account-only API refuses multiple eligible candidates instead of picking one arbitrarily. Cancelled or expired selected terms retain the existing no-grant rules, and missing or mismatched explicit targets refuse.

No new SQL or payment provider is activated. The explicit local test adapter lives in core-payments/testing and refuses non-synthetic databases or real-service credentials. Source/consumer and current browser/package qualification remain separate; the older library/billing checkpoint predates this correction.

Customer billing now composes a reusable prop-driven SubscriptionCheckout form. Previously View Plans led back to registration with no customer checkout control. Selection is side-effect free; current enabled providers, full interval quotes, pending/error/retry controls and protected server ownership/pricing are retained. Real merchant activation remains a separate reviewed step.

Subscription reminders use /account/billing and the runtime site origin. An invalid external origin suppresses the email. Stripe automatic renewals are excluded from manual renewal reminders unless cancellation at period end is set. Expiry reminders claim the current period in the audit log under the subscription lock before notification. A previous term does not suppress later terms. The audit claim records a decision to notify, not confirmed delivery. A crash or queue outage after that decision needs delivery reconciliation.

Expiry and grace sweeps recheck both deadlines before changing access. An expired grace date cannot mark a renewed subscription past due. An old past-due status cannot cancel a term with remaining paid or grace time.

Direct reminders, expirations and cancellations go to verified, writable, non-guest and unbanned owners only. In-app membership notices retain their organization scope. Trial warnings require a unique owner and the current trial entitlement under lock. The D-3 and D-1 claims retain the old daily suppression keys and use separate flags for each new trial and end time. The link uses the runtime brand. An ambiguous delivery error after a committed claim needs review before retrying. These checks do not enable trials.

Billing and trial messages carry account and organization identifiers outside the rendered fields. The standard email queue verifies the current recipient, address, ownership and account status before enqueue and again after rendering on every attempt. It refuses older unbound jobs for these four templates. Custom transports must preserve these checks.
