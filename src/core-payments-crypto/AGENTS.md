# core-payments-crypto -- AGENTS.md

Free module. NOWPayments cryptocurrency payment provider for the core-payments system. Requires core-payments (imports its types/schema/factory).

**Project owns:** Webhook route (`app/api/webhooks/nowpayments/`), NOWPayments entry in `config/payment-providers.ts`.

## Wiring Into a Project

1. **Register:** Import `@/core-payments-crypto/register` as side-effect in `server.ts`
2. **Provider config:** Add NOWPayments entry to `config/payment-providers.ts`
3. **Webhook:** Keep `app/api/webhooks/nowpayments/route.ts` in place (Next.js routing)
4. **Env vars:** Set `NOWPAYMENTS_TEST_API_KEY` and `NOWPAYMENTS_TEST_IPN_SECRET` of a sandbox account. With `PAYMENTS_MODE=live` it is `NOWPAYMENTS_API_KEY` and `NOWPAYMENTS_IPN_SECRET`

The module auto-registers the provider via `registerPaymentProvider('nowpayments', ...)` when imported.

Token packs work like memberships: one invoice per order, paid in full. A `refunded` IPN takes the tokens back or ends the membership the invoice paid for, also when it arrives first. There are no automatic renewals.

Crypto checkout inspection uses GET payment status with an actual payment ID and verifies original order, invoice, exact fiat amount and currency. Invoice IDs are not payment IDs; unavailable/partial evidence does not release a checkout. See ../core-subscriptions/CHECKOUT_RECONCILIATION_NOTES.md.
