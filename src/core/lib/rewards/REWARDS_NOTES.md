# Transactional reward handler protocol

Free generic infrastructure. Paid modules retain their catalog, campaign, journey, eligibility and grant logic. Core never imports a paid module.

Installed modules register bounded payload validators and transactional handlers. The caller provides server-derived customer/organization and source UUIDs, owns authorization and locking, and persists an immutable idempotency receipt with its state change in the same transaction. A handler must not perform external I/O or commit independently. Missing handlers fail closed. Scope, payload and returned receipt are validated; handler scope/payload are frozen.

The calendar uses source=reward-calendar and sourceId=campaign UUID. Gifts registers gift payload {giftId, quantity}; its inventory ledger uses the claim UUID. Type registration does not authorize a token credit or establish entitlement. Financial adapters must implement their own holds, budget, bucket and vault policy. No generic token handler is installed by this primitive.
