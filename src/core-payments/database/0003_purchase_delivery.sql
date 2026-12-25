CREATE TABLE public.saas_purchase_deliveries (
  transaction_id varchar(64) PRIMARY KEY CHECK (transaction_id ~ '^[a-f0-9]{64}$'),
  deployment_id uuid NOT NULL,
  capture_id uuid UNIQUE REFERENCES public.saas_purchase_attributions(id) ON DELETE SET NULL,
  financial_digest varchar(64) NOT NULL CHECK (financial_digest ~ '^[a-f0-9]{64}$'),
  state varchar(12) NOT NULL CHECK (state IN ('pending','sending','submitted','rejected','uncertain','cancelled')),
  ready_at timestamp NOT NULL,
  expires_at timestamp NOT NULL,
  attempt_id uuid,
  attempt_started_at timestamp,
  finished_at timestamp,
  CHECK ((state = 'sending') = (attempt_id IS NOT NULL)),
  CHECK ((state = 'sending') = (attempt_started_at IS NOT NULL)),
  CHECK ((state IN ('pending','sending')) = (finished_at IS NULL))
);

CREATE INDEX saas_purchase_deliveries_pending_idx
  ON public.saas_purchase_deliveries(deployment_id, ready_at, transaction_id)
  WHERE state = 'pending';
CREATE INDEX saas_purchase_deliveries_sending_idx
  ON public.saas_purchase_deliveries(deployment_id, attempt_started_at)
  WHERE state = 'sending';
CREATE INDEX saas_purchase_deliveries_retention_idx
  ON public.saas_purchase_deliveries(expires_at, transaction_id);
