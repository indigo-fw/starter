CREATE UNIQUE INDEX saas_checkout_payment_link_parent_idx
  ON public.saas_subscription_checkouts
  (id, organization_id, provider_id, subscription_id, kind, provider_reference);

CREATE UNIQUE INDEX saas_checkout_payment_link_grant_idx
  ON public.saas_subscription_payment_grants
  (id, organization_id, provider_id, subscription_id);

CREATE TABLE public.saas_subscription_checkout_payment_links (
  checkout_id uuid PRIMARY KEY,
  payment_grant_id text NOT NULL UNIQUE,
  organization_id text NOT NULL,
  provider_id varchar(50) NOT NULL,
  subscription_id text NOT NULL,
  checkout_kind varchar(20) NOT NULL CHECK (checkout_kind = 'subscription'),
  provider_checkout_reference varchar(255) NOT NULL,
  receipt_sha256 varchar(64) NOT NULL CHECK (receipt_sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamp NOT NULL,
  FOREIGN KEY (checkout_id, organization_id, provider_id, subscription_id,
    checkout_kind, provider_checkout_reference)
    REFERENCES public.saas_subscription_checkouts
    (id, organization_id, provider_id, subscription_id, kind, provider_reference)
    ON DELETE CASCADE,
  FOREIGN KEY (payment_grant_id, organization_id, provider_id, subscription_id)
    REFERENCES public.saas_subscription_payment_grants
    (id, organization_id, provider_id, subscription_id)
    ON DELETE CASCADE
);

CREATE FUNCTION public.indigo_checkout_payment_link_immutable() RETURNS trigger
LANGUAGE plpgsql AS $body$
BEGIN
  IF NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'Checkout payment link is immutable';
  END IF;
  RETURN NEW;
END;
$body$;

CREATE TRIGGER indigo_checkout_payment_link_immutable BEFORE UPDATE
  ON public.saas_subscription_checkout_payment_links FOR EACH ROW
  EXECUTE FUNCTION public.indigo_checkout_payment_link_immutable();
