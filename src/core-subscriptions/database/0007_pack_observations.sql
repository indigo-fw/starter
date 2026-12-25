CREATE TABLE public.saas_pack_payment_observations (
  checkout_id uuid PRIMARY KEY REFERENCES public.saas_subscription_checkouts(id) ON DELETE CASCADE,
  provider_id varchar(50) NOT NULL,
  payment_reference varchar(255) NOT NULL,
  UNIQUE (provider_id, payment_reference)
);
--> statement-breakpoint
INSERT INTO public.saas_pack_payment_observations (checkout_id,provider_id,payment_reference)
SELECT checkout_id,provider_id,payment_reference FROM public.saas_token_pack_receipts
WHERE checkout_id IS NOT NULL;
