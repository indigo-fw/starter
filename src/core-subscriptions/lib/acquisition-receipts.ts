import { saasSubscriptionPaymentGrants as grants } from '../schema/subscriptions';
import { subscriptionCheckoutReceiptDigest } from './checkout-payment-link';
import { type SQL, sql } from 'drizzle-orm';

// Staff analytics only. The caller supplies normalized processor observations, never a request parameter.
// A recorded receipt is evidence of fulfillment, not proof of final processor settlement.
export function acquisitionReceipts(processor: SQL) {
  return sql`SELECT user_id,currency,amount_cents,paid_at,state FROM (${linkedReceipts(processor)}) receipts`;
}

// Analytics only. Restrict to a currently active period and its own recorded charge.
// A pack, a trial or an old paid period must never qualify a different membership.
export function currentPaidMembers(processor: SQL) {
  return sql`SELECT r.user_id,r.organization_id FROM (${linkedReceipts(processor)}) r
 JOIN public.saas_subscriptions s ON s.id=r.subscription_id AND s.organization_id=r.organization_id AND s.provider_id=r.provider_id
 JOIN public.saas_subscription_payment_grants g ON g.id=r.grant_id AND g.subscription_id=s.id AND g.organization_id=s.organization_id AND g.provider_id=s.provider_id
 AND g.period_start=s.current_period_start AND g.period_end=s.current_period_end AND g.plan_id=s.plan_id AND g.interval=s.interval
 WHERE r.state='paid' AND r.amount_cents>0 AND r.paid_at<=statement_timestamp() AT TIME ZONE 'UTC'
 AND s.status='active' AND s.current_period_start<=statement_timestamp() AT TIME ZONE 'UTC' AND s.current_period_end>statement_timestamp() AT TIME ZONE 'UTC'
 GROUP BY r.user_id,r.organization_id HAVING count(*)=1`;
}
function linkedReceipts(processor: SQL) {
  return sql`
 WITH processor_rows AS (${processor}),
 charges AS (
 SELECT c.id,c.user_id,c.organization_id,c.subscription_id,c.provider_id,c.kind,l.payment_grant_id AS grant_id,
 coalesce(p.currency,${grants.currency}) AS currency,coalesce(p.amount_cents,${grants.amountCents}) AS amount_cents,
 coalesce(p.paid_at,${grants.paidAt}) AS paid_at,
 CASE
 WHEN NOT (
  x.reference IS NOT NULL AND x.provider=c.provider_id AND x.org=c.organization_id
  AND x.reference=c.provider_reference AND x.checkout=c.id::text AND x.customer=c.user_id AND (x.buyer IS NULL OR x.buyer=c.user_id)
  AND x.receipt=coalesce(p.payment_reference,${grants.paymentReference})
  AND x.amount=coalesce(p.amount_cents,${grants.amountCents}) AND x.currency=coalesce(p.currency,${grants.currency})
  AND x.amount>0 AND x.observations=1
  AND coalesce(p.paid_at,${grants.paidAt})>=date_trunc('second',c.created_at)
  AND NOT EXISTS(SELECT 1 FROM public.saas_billing_continuity h WHERE h.organization_id=c.organization_id AND h.state='held')
  AND NOT EXISTS(SELECT 1 FROM public.saas_checkout_payment_amounts a WHERE a.checkout_id=c.id AND a.conflicted)
  AND EXISTS(SELECT 1 FROM public.member m WHERE m.organization_id=c.organization_id AND m.user_id=c.user_id AND m.role='owner'
    AND m.created_at<=c.created_at AND NOT EXISTS(SELECT 1 FROM public.member n WHERE n.id<>m.id AND (n.organization_id=m.organization_id OR n.user_id=m.user_id)))
 ) IS TRUE THEN 'held'
 WHEN c.kind='token_pack' AND p.id IS NOT NULL AND l.checkout_id IS NULL
  AND p.provider_id=c.provider_id AND p.user_id=c.user_id AND p.organization_id=c.organization_id
  AND p.pack_id=c.pack_id AND p.amount_cents=c.amount_cents AND p.currency=c.currency AND p.tokens=c.expected_allowance
  AND o.payment_reference=p.payment_reference AND o.provider_id=c.provider_id
  AND credit.organization_id=c.organization_id AND credit.reason='purchase' AND credit.amount=p.tokens
  AND credit.metadata->>'providerId'=p.provider_id AND credit.metadata->>'packId'=p.pack_id
  AND credit.metadata->>'paymentReference'=p.payment_reference AND credit.metadata->>'bucket'='purchased'
  THEN CASE WHEN c.status='fulfilled' AND c.payment_status='accepted' AND c.allowance_credited
    AND p.refunded_at IS NULL AND p.refunded_tokens=0 AND p.refund_ledger_id IS NULL AND x.state='paid' THEN 'paid'
   WHEN c.status='refunded' AND c.payment_status='refunded' AND NOT c.allowance_credited
    AND p.refunded_at>=p.paid_at AND x.state='refunded' AND (
     (p.refunded_tokens=0 AND p.refund_ledger_id IS NULL)
     OR (p.refunded_tokens>0 AND rev.organization_id=c.organization_id AND rev.reason='refund' AND rev.amount=-p.refunded_tokens
      AND rev.metadata->>'providerId'=p.provider_id AND rev.metadata->>'packId'=p.pack_id AND rev.metadata->>'paymentReference'=p.payment_reference)
    ) THEN 'refunded' ELSE 'held' END
 WHEN c.kind='subscription' AND p.id IS NULL AND c.status='fulfilled' AND c.payment_status='accepted'
  AND x.state='paid' AND l.receipt_sha256=${subscriptionCheckoutReceiptDigest()}
  AND ${grants.planId}=c.plan_id AND ${grants.interval}=c.interval AND ${grants.periodEnd}>${grants.periodStart}
  AND (c.currency IS NULL OR c.currency=${grants.currency}) AND (c.amount_cents IS NULL OR c.amount_cents=${grants.amountCents})
  AND (c.expected_allowance=0 OR c.allowance_credited)
  AND ((${grants.tokenAmount}=0 AND ${grants.ledgerId} IS NULL)
   OR (${grants.tokenAmount}>0 AND credit.organization_id=c.organization_id AND credit.reason='subscription_grant'
    AND credit.amount=${grants.tokenAmount} AND credit.metadata->>'paymentGrantId'=${grants.id} AND credit.metadata->>'bucket'=${grants.tokenBucket}))
  THEN 'paid'
 ELSE 'held' END AS state
 FROM public.saas_subscription_checkouts c
 LEFT JOIN processor_rows x ON x.provider=c.provider_id AND x.reference=c.provider_reference
 LEFT JOIN public.saas_token_pack_receipts p ON p.checkout_id=c.id
 LEFT JOIN public.saas_pack_payment_observations o ON o.checkout_id=c.id
 LEFT JOIN public.saas_subscription_checkout_payment_links l ON l.checkout_id=c.id
 LEFT JOIN ${grants} ON ${grants.id}=l.payment_grant_id
 LEFT JOIN public.saas_token_transactions credit ON credit.id=coalesce(p.ledger_id,${grants.ledgerId})
 LEFT JOIN public.saas_token_transactions rev ON rev.id=p.refund_ledger_id
 WHERE c.payment_status IN ('accepted','refunded') OR c.status='review' OR p.id IS NOT NULL OR l.checkout_id IS NOT NULL
 OR x.state IN ('paid','refunded','held')
 ), original AS (
 SELECT subscription_id,organization_id,provider_id,min(user_id) AS buyer,min(currency) AS currency,
 count(*)=1 AND bool_and(state='paid') AS verified FROM charges
 WHERE kind='subscription' GROUP BY subscription_id,organization_id,provider_id
 )
 SELECT user_id,currency,amount_cents,paid_at,state,organization_id,subscription_id,provider_id,grant_id FROM charges
 UNION ALL
 SELECT d.user_id,g.currency,g.amount_cents,g.paid_at,
 CASE WHEN a.verified AND a.buyer=d.user_id AND a.currency=d.currency AND d.currency=g.currency
  AND g.provider_id='local-test' AND g.payment_reference ~ '^local-renewal:[a-f0-9-]{36}$'
  AND d.next_interval=g.interval AND d.period_end=g.period_end AND prev.period_end=g.period_start AND prev.next_amount=g.amount_cents
  AND g.paid_at>=g.period_start AND g.paid_at<g.period_end AND g.plan_id=sub.plan_id
  AND d.quote=encode(sha256(convert_to(replace((jsonb_build_array(
    d.user_id,d.organization_id,d.subscription_id,substr(g.payment_reference,15),prev.id,g.amount_cents,
    g.currency,to_char(g.paid_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ||
    CASE WHEN retry.id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(retry.id) END)::text,', ',','),'UTF8')),'hex')
  AND ((g.token_amount=0 AND g.ledger_id IS NULL)
    OR (g.token_amount>0 AND credit.organization_id=d.organization_id AND credit.reason='subscription_grant'
      AND credit.amount=g.token_amount AND credit.metadata->>'paymentGrantId'=g.id AND credit.metadata->>'bucket'=g.token_bucket))
 THEN 'paid' ELSE 'held' END AS state,d.organization_id,d.subscription_id,g.provider_id,g.id
 FROM public.saas_membership_decisions d
 LEFT JOIN public.saas_subscriptions sub ON sub.id=d.subscription_id AND sub.organization_id=d.organization_id
 LEFT JOIN original a ON a.subscription_id=d.subscription_id AND a.organization_id=d.organization_id AND a.provider_id=sub.provider_id
 LEFT JOIN public.saas_subscription_payment_grants g ON g.id=d.id AND g.subscription_id=d.subscription_id AND g.organization_id=d.organization_id AND g.provider_id=sub.provider_id
 LEFT JOIN public.saas_token_transactions credit ON credit.id=g.ledger_id
 LEFT JOIN public.saas_membership_decisions prev ON prev.subscription_id=d.subscription_id AND prev.sequence_no=d.sequence_no-1 AND prev.user_id=d.user_id
   AND prev.organization_id=d.organization_id AND prev.currency=d.currency AND prev.next_interval=d.next_interval AND prev.action<>'cancel'
 LEFT JOIN LATERAL (SELECT r.id FROM public.saas_local_renewal_attempts r WHERE r.decision_id=prev.id ORDER BY r.recorded_at DESC LIMIT 1) retry ON true
 WHERE d.action='settled'`;
}
