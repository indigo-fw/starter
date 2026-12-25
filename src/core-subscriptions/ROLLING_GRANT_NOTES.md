# Rolling subscription token grants

The default remains calendar-month grants. Projects may opt into BillingConfig.rollingTokenGrant with days (1-366), eligible intervals, and bucket (plan or purchased). The purchased bucket is permanent storage, not a claim that an allowance was bought as a token pack.

Rolling grants consider the account's latest subscription_grant ledger timestamp plus optional imported history from getHistoricalSubscriptionGrantAt. A credit exactly N elapsed days old still blocks; it becomes due after that boundary. Late jobs issue one allowance, not a backfill for every missed interval. A future timestamp blocks rather than being ignored. Purchases do not reset subscription cadence.

Only active subscriptions with a known paid end and a configured interval are eligible. The current worker still enforces start/expiry and snapshot validation. Trials, past_due, cancellation and unconfigured intervals receive no periodic rolling grant. Configure monthly exclusion when monthly credits belong to successful renewal fulfilment.

## Atomicity and migration evidence

Each periodic attempt takes a PostgreSQL NO KEY UPDATE lock on the organization. This serializes overlapping subscriptions without conflicting with the KEY SHARE locks acquired by token-credit foreign keys. The latest credit is read after taking that lock. The subscription claim and token credit commit together; financial-policy failures roll both back. The claim compares account, plan, status, interval, dates and prior claim, and checks the paid end using the database clock.

Rolling claim keys use R:<epoch milliseconds>, fitting the existing lastGrantPeriodKey column. Switching back to calendar mode with a rolling claim fails explicitly. Upfront yearly grants, calendar expiry lots and reset-on-grant cannot be combined with rolling mode. Rolling cadence itself needs no new columns; migration 0026 adds the payment-receipt prerequisite described below.

The optional imported-history dependency runs inside that transaction. Null means verified absence of prior history; incomplete/unavailable evidence must throw. It must read local migration evidence, not contact a payment provider. Do not rewrite legacy ledger classifications solely to seed the scheduler.

## Paid fulfilment boundary

Migration 0026 and grantPaidSubscriptionTokens now provide durable payment-to-credit receipts with the same account lock. Periodic grants require a valid fulfilled receipt for the current term by default, including its ledger evidence. Explicit requirePaymentReceipt:false is reserved for independently authorized non-payment allowances. Source import cannot bypass payment evidence by selecting that flag. See PAYMENT_GRANT_NOTES.md for replay, provider support and remaining lifecycle/import gaps.

The stock grantSubscriptionTokensForOrg wrapper still chooses one grantable row. The sweep handles each candidate under the account lock; provider-specific activation and its historical fallback need further lifecycle review before imported history becomes executable.
