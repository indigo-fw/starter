CREATE TABLE public.saas_local_renewal_attempts (
 id uuid PRIMARY KEY,
 decision_id text NOT NULL REFERENCES public.saas_membership_decisions(id) ON DELETE CASCADE,
 predecessor uuid NOT NULL,
 evidence text NOT NULL CHECK (evidence ~ '^[0-9a-f]{64}$'),
 reason text NOT NULL CHECK (reason IN ('outage','soft','permanent','revoked')),
 failures integer NOT NULL CHECK (failures BETWEEN 0 AND 4),
 recorded_at timestamptz NOT NULL,
 retry_at timestamptz,
 CHECK (retry_at IS NULL OR retry_at > recorded_at),
 CHECK (reason <> 'revoked' OR retry_at IS NULL),
 CHECK (failures < 4 OR retry_at IS NULL),
 UNIQUE(decision_id, predecessor)
);
--> statement-breakpoint
CREATE INDEX saas_renewal_attempt_history ON public.saas_local_renewal_attempts(decision_id, recorded_at DESC);
