CREATE TABLE public.saas_checkout_payment_amounts (
  checkout_id uuid REFERENCES public.saas_subscription_checkouts (id) ON DELETE CASCADE,
  receipt_sha256 varchar(64) NOT NULL CHECK (receipt_sha256 ~ '^[a-f0-9]{64}$'),
  tax_cents integer NOT NULL CHECK (tax_cents >= 0),
  shipping_cents integer NOT NULL CHECK (shipping_cents >= 0),
  conflicted boolean NOT NULL DEFAULT false,
  CONSTRAINT saas_checkout_payment_amounts_pkey PRIMARY KEY (checkout_id)
);
