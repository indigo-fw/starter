CREATE TABLE public.saas_payment_reviews (
  id uuid PRIMARY KEY,
  provider_id varchar(50) NOT NULL CHECK (provider_id = 'stripe'),
  environment varchar(4) NOT NULL CHECK (environment IN ('live','test')),
  account_scope varchar(100) NOT NULL,
  provider_event_id varchar(255) NOT NULL,
  event_type varchar(64) NOT NULL,
  charge_id varchar(255) NOT NULL,
  payment_reference varchar(255),
  dispute_id varchar(255),
  dispute_status varchar(64),
  amount_minor integer NOT NULL CHECK (amount_minor > 0),
  currency varchar(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  original_minor integer,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  acknowledged_at timestamptz,
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  UNIQUE (provider_id, environment, account_scope, provider_event_id),
  CHECK (
    (event_type = 'charge.refunded' AND original_minor IS NOT NULL AND original_minor >= amount_minor AND dispute_id IS NULL AND dispute_status IS NULL)
    OR (event_type IN ('charge.dispute.created','charge.dispute.updated','charge.dispute.closed','charge.dispute.funds_withdrawn','charge.dispute.funds_reinstated')
        AND original_minor IS NULL AND dispute_id IS NOT NULL AND dispute_status IS NOT NULL)
  )
);
CREATE INDEX saas_review_inbox ON public.saas_payment_reviews ((acknowledged_at IS NULL),received_at DESC,id DESC);
CREATE INDEX saas_review_charge ON public.saas_payment_reviews (provider_id,environment,account_scope,charge_id);
