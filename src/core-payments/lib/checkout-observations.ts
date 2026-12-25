import { saasPaymentTransactions as payment } from '../schema/payments';
import { TransactionStatus as Status } from '../types/payment';
import { sql } from 'drizzle-orm';

// Only where the processor checkout ID is the native order ID. Never infer ownership from a nullable actor.
export function checkoutObservations() {
  const local = sql`${payment.rawRequest}->'localTestCheckout'='1'::jsonb`;
  const metadata = sql`CASE WHEN ${local} OR ${payment.providerId}='inovio' THEN ${payment.rawRequest}->'metadata' ELSE ${payment.rawRequest} END`;
  return sql`SELECT (${metadata})->>'billingCheckoutId' AS checkout,(${metadata})->>'userId' AS customer,
 CASE WHEN ${local} THEN 'local-test:' || ${payment.id}
 WHEN ${payment.providerId} IN ('nowpayments','inovio') THEN ${payment.providerId} || ':' || ${payment.id} END AS receipt, ${payment.id} AS reference,${payment.providerId} AS provider,
 ${payment.organizationId} AS org,${payment.userId} AS buyer,${payment.currency} AS currency,
 CASE WHEN ${payment.transactionType}='capture' THEN ${payment.capturedAmountCents} ELSE ${payment.amountCents} END AS amount,
 CASE WHEN ${payment.rawRequest}->>'test'='true' AND (${local}) IS NOT TRUE THEN 'inactive'
 WHEN ${payment.transactionType}='capture' AND ${payment.status}=${Status.CAPTURED} AND ${payment.capturedAmountCents} BETWEEN 1 AND ${payment.authorizedAmountCents} THEN 'paid'
 WHEN ${payment.transactionType}='payment' AND ${payment.status}=${Status.SUCCESSFUL} THEN 'paid'
 WHEN ${payment.transactionType}='payment' AND ${payment.status}=${Status.REFUNDED} THEN 'refunded'
 WHEN ${payment.status} IN (${Status.FAILED},${Status.PENDING},${Status.AUTHORIZED},${Status.VOIDED}) THEN 'inactive'
 ELSE 'held' END AS state,
 CASE WHEN ${payment.providerTxId} IS NULL THEN 1 ELSE count(*) over (partition by ${payment.providerId},${payment.providerTxId}) END AS observations
 FROM ${payment}`;
}
