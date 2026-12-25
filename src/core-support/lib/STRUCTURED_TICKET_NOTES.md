# Structured support intake

Prepared 2026-10-27. The optional helper creates an ordinary saas_tickets row and its initial saas_ticket_messages row on the caller's transaction. It never opens another connection, sends mail, notifies a provider or creates a separate moderation queue. The existing support administration lists and replies to these tickets.

The server supplies source, authenticated user, organization and registered-site scopeKey. Request UUID is both ticket and first-message ID. The first message carries a scope digest and exact request hash in a private receipt envelope; customer/admin get views strip only that server-created first-message envelope. A changed request hash or an occupied foreign UUID refuses. Ordinary form/chat messages and later replies remain unchanged. Only trusted integration code computes the request hash from every accepted command field and scope, including exact target publication evidence.

Creation holds the account write fence and serializes per user and UUID, checks exact replay before the ten-tickets-per-hour database cap, then inserts the ticket and first message atomically. Unknown failures must roll back the caller transaction. Read receipts use the owner, organization, source and scope digest. Helpers are internal, not a customer RPC surface or a substitute for authenticated policy.

Before exposing a bridge, explicitly register registerStructuredTicketPrivacy for the same intake source. It exports owned structured threads in bounded pages and deletes their complete ticket/message graph after durable account fencing. It is idempotent and opt-in; it does not retrofit unrelated ordinary support/chat retention or staff identity erasure. Prepared private adapters disable writes after disposal, including disposal during an awaited save.

There is no new schema or migration. Apply the existing support schema and register its root routes/admin module before enabling an intake. No mail notification is installed here. Native community integration tests use actual support tables, transactions and cascades in fresh disposable databases; there are no source/customer or product database writes.


## Source privacy across process restarts

Declare registerStructuredTicketPersistence(db, source) in the project support startup, independently of whether a matching intake/report bridge is enabled. The declaration installs the same named, owner/source-scoped export and fenced whole-thread erasure handlers without querying a database or making a provider/mail request. It uses an explicit validated source, never content scanning or marker discovery, and never includes ordinary form/chat or another source/customer. Keep the declaration until retained data is gone; a feature toggle is not retirement. Existing support tables/migrations must be installed.

Optional bridges still call registerStructuredTicketPrivacy before exposure. When a persistent declaration exists they borrow its named pair; releasing that handle cannot remove the declaration. Otherwise the helper preserves the temporary bridge-owned behavior. Both APIs return a callable with isCurrent(), which describes the backing privacy registration. A bridge separately owns its active/disposed state and should check registration currency before and after awaited operations. Replacing or shutting down the declaration invalidates older borrowed handles. Older owned disposers cannot remove a new declaration.

The process-global source registry is capped at 64, observable through support.structuredTicketPrivacy and evicted by owned registration disposal. Repeated declarations share one current owner handle across server module graphs without invalidating bridges; explicit shutdown followed by a new declaration creates a fresh lifetime. A failed second hook registration removes its orphan export callback. Sources share the same validation contract as structured receipt creation; form/chat, paths, uppercase and overlong identifiers refuse. This module has no paid-chat dependency and does not enable any intake bridge.

Native acceptance covers saved report recovery after bridge disposal/restart with no publishing runtime, account-fence failures, deletion of staff replies through the native cascade, retention of other customers/ordinary/undeclared sources, and ticket/message pages beyond 100 rows. The private source declaration also has acceptance through actual project support startup in a fresh normally migrated database. These are separate from installed product/browser acceptance. No schema change or real notification/provider call is required.

## Grouped reports

appendStructuredTicket borrows the caller's transaction and account fence. The first message retains the existing envelope and request hash. A later request UUID binds the complete rendered body including its server-built target references. Callers must encode all variable fields in that body. A retry checks the first envelope's owner, organization, source and registered site even after closure. A new report continues the newest open, unresolved thread in that scope and observes the ordinary unanswered-message limit. A closed thread stays closed. No notifications, provider calls or chat dependency are introduced.

The optional beforeAppend callback runs under the intake owner lock only for a new command. Use it for source-specific duplicate and rate checks on the caller's transaction. Resolved and closed tickets retain their receipts.

Structured account exports include the saved topic from the optional ticket topics table. The owner and registered source filter apply to the enclosing ticket query. Missing topic support yields null without querying the optional table. Ticket deletion cascades to its topic.
