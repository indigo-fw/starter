-- Keep this decision across handler retries, independently of short-lived delivery claims.
CREATE TABLE public.saas_payment_event_routes (
  environment varchar(4) NOT NULL CHECK (environment IN ('live','test')),
  account_scope varchar(100) NOT NULL,
  provider_event_id varchar(255) NOT NULL,
  destination varchar(8) NOT NULL CHECK (destination IN ('review','refund')),
  evidence_sha256 varchar(64) NOT NULL CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (environment, account_scope, provider_event_id)
);
