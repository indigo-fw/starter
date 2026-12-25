-- Refuse ambiguous existing links. Never merge accounts or select a winner.
CREATE UNIQUE INDEX indigo_social_provider_subject ON public.account(provider_id,account_id)
  WHERE provider_id IN ('google','discord');
--> statement-breakpoint
-- Short-lived, one-use bindings only. No raw state, session, provider tokens or user identifiers.
CREATE TABLE public.indigo_guest_oauth_states (
  state_digest char(64) PRIMARY KEY,
  binding_digest char(64) NOT NULL,
  expires_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX indigo_guest_oauth_expiry ON public.indigo_guest_oauth_states(expires_at);
