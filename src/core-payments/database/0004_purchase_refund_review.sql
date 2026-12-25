CREATE TABLE public.saas_purchase_refund_reviews (
  transaction_id varchar(64) PRIMARY KEY REFERENCES public.saas_purchase_deliveries(transaction_id) ON DELETE CASCADE,
  state varchar(12) NOT NULL CHECK (state IN ('uncertain','submitted','rejected','cancelled')),
  reserved_at timestamp NOT NULL,
  finished_at timestamp,
  CHECK ((state = 'uncertain') = (finished_at IS NULL))
);
