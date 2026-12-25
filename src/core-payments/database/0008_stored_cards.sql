-- Cards of memberships that began at another biller with the same processor account.
-- Only the processor's own card reference is kept, and only sealed. NULL means the
-- card must not be charged again. The lookup is a keyed hash, so a bank update that
-- names the customer finds the row without opening any of them.
CREATE TABLE public.saas_stored_cards (
  provider_id varchar(50) NOT NULL,
  provider_subscription_id text NOT NULL,
  organization_id text NOT NULL REFERENCES public.organization(id) ON DELETE CASCADE,
  customer_lookup text CHECK (customer_lookup ~ '^[0-9a-f]{64}$'),
  sealed text,
  updated_at timestamp NOT NULL DEFAULT timezone('UTC', now()),
  PRIMARY KEY (provider_id, provider_subscription_id),
  CHECK (sealed IS NULL OR customer_lookup IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX saas_stored_cards_customer_idx ON public.saas_stored_cards (provider_id, customer_lookup);
