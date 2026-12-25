-- Terms of a membership that was already paid at another biller when this application
-- took over its renewals. Stands in for the checkout and the receipt that do not exist
-- here, for the first term only. Every later term has its own payment.
CREATE TABLE public.saas_opening_terms (
  subscription_id text PRIMARY KEY REFERENCES public.saas_subscriptions(id) ON DELETE CASCADE,
  organization_id text NOT NULL REFERENCES public.organization(id) ON DELETE CASCADE,
  source_id text NOT NULL UNIQUE,
  billing_interval varchar(10) NOT NULL CHECK (billing_interval IN ('monthly','quarterly','yearly')),
  currency char(3) NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  price_cents integer NOT NULL CHECK (price_cents > 0),
  first_price_cents integer CHECK (first_price_cents > 0 AND first_price_cents <= price_cents),
  period_start timestamp NOT NULL,
  period_end timestamp NOT NULL,
  failures smallint NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 3),
  charge_after timestamp,
  offer_used boolean NOT NULL DEFAULT false,
  former_biller_stopped_at timestamp NOT NULL,
  -- Set when both billers had charged one term and a person was told to refund one.
  charged_twice_at timestamp,
  card_requested_at timestamp,
  created_at timestamp NOT NULL DEFAULT timezone('UTC', now()),
  CHECK (period_end > period_start),
  CHECK (failures = 0 OR charge_after IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX saas_opening_terms_organization_idx ON public.saas_opening_terms (organization_id);
