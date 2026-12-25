# One-time payment routing across server bundles

Startup and the Next.js webhook route run separate module graphs in the same server process. Their handler registrations must use the process-global indigo.paymentWebhookHandlers symbol. A module-local map can acknowledge a signed token-pack callback with200 while no token credit is created. The actual isolated browser reproduction is retained separately; same-process unit/native mocks alone did not expose this boundary.

The registry preserves last-registration-wins replacement, explicit clear and bounded64valid trusted type keys. Memory telemetry observes its current size. No caller-controlled API installs handlers. The registry is shared within one process, not across independent deployments or processes; each serving process still needs its normal module startup.

Explicit metadata.type requires a matching one-time handler in shared reconciliation and both provider routes. An unknown or empty purchase type must not fall through to subscription handling and return success. Unknown handlers fail with NOT_IMPLEMENTED inside the existing route failure boundary, alert staff and release any claimed event for provider retry. Once its module is correctly registered, the original event can be retried. Untyped subscription events retain existing behavior. A typed NOWPayments event without a stable event identity also fails without claiming or releasing an invented key.

Signature verification, enabled-provider gating, organization ownership, stable financial receipt/credit/refund idempotency and all existing holds remain authoritative. This fix creates no payment or wallet and enables no real provider. There is no new migration. Registration limits are trusted code bounds, not customer purchase limits.

## Previously acknowledged events

An older missing-handler delivery may already have a successful event claim despite no wallet credit. Deploying the registry fix does not erase that claim, and ordinary replay correctly remains a duplicate. Recover the original owned checkout through the existing authenticated processor inspection and normal stable receipt/ledger fulfilment. Do not delete payment claims, mark a checkout paid manually or create another purchase. Native actual-session acceptance preserves the old claim, credits once through billing-admin recovery while new purchases are disabled, and survives both original-event and fresh-event replay. No production recovery was executed during this work.

## Payment review inbox

Migration 0005 retains minimal processor evidence for partial charge refunds, disputed or ambiguous full refunds and five dispute notifications. Stripe signature verification still comes first. The review insert is its own idempotency claim and storage failure returns a retryable error. The same event ID with different evidence in one environment and account is a conflict. Direct platform events have no merchant account ID in this envelope. The platform scope identifies this installation only. Never infer a customer, merchant mapping, payment decision or external settlement from these notices.

The refund amount on a charge is cumulative. Do not sum successive notifications. A dispute amount is the amount in question, not a balance movement. No review event enters a fulfilment handler or triggers refunds, credits, reversals, payouts, analytics or customer alerts. Existing successful one-time refund processing requires a fully captured, paid, undisputed charge with a matching full refund, intent and routing type. Unroutable refunds stay for manual investigation. Previously discarded events, processor statements and missing webhook subscriptions require independent reconciliation. Test and live accounts stay separate.

Stripe references: [event types](https://docs.stripe.com/api/events/types), [charges](https://docs.stripe.com/api/charges/object), [disputes](https://docs.stripe.com/api/disputes/object).

### Signed callback scope

Migration 0006 binds the review or refund destination and a digest of normalized evidence before a refund can reach a purchase handler. Failed handlers may retry unchanged evidence. A review event and its routing decision commit together. Older review evidence remains protected. Earlier automatic claims still rely on the existing delivery and receipt ledgers. Reconcile pre-installation events separately.

Check the signed [Stripe event](https://docs.stripe.com/api/events/object) against the configured [key mode](https://docs.stripe.com/keys). Only a platform event in the configured environment can trigger money handling. Connected accounts and other modes can supply scoped review evidence only. Unsupported organization contexts, inconsistent modes, malformed verified notices and failed storage require retry or operator intervention. Verification and mapping failures never attach the posted body to an alert.

Only the isolated local merchant identifies itself as synthetic on the server-created adapter. It checks its disposable database, signature, mock setting and disabled real services before returning a local receipt. It cannot emit signed Stripe evidence. Never set this property on a real provider or use a client-supplied marker.

### Stripe membership terms

Activation, subscription updates, checkout recovery and full-cycle invoice mapping require one fully listed item with quantity one, a usable period and a configured Stripe price for exactly the reported interval. Unmapped prices never select the free plan. A conflicting checkout plan stops activation. The verified event error follows the existing reconciliation alert path. Terminal cancellation still checks ownership even if no current price can be resolved. Ambiguous paid invoices retain the existing unreconciled invoice signal. Delayed receipts use the invoiced period.

See [subscription items](https://docs.stripe.com/api/subscription_items/object) and [event ordering](https://docs.stripe.com/webhooks#event-ordering).

### Concurrent membership callbacks

Wire readSubscriptionRevision in the payments dependencies for Stripe subscription checkout, recovery, changes and failed invoices. The verified adapter reads the local subscription revision before asking Stripe for current state. Subscription activation and updates compare it again under the row lock. A stale response, including one for the same billing dates, requires retry. A missing row is distinct from an absent reader. No database lock is held over the network. The revision is internal to one delivery and is never taken from checkout metadata or used as durable payment evidence.

Terminal cancellation retains its existing ownership and closed-state checks. A concurrent local renewal, dunning change or cancellation cannot be overwritten by an older nonterminal observation. A processor-only change after the lookup still requires a subsequent event or reconciliation. One-time purchases do not read subscription revisions. Paid invoice grants still require separate receipt evidence.
