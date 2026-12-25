CREATE TABLE public.saas_checkout_analytics_origins (
  id uuid PRIMARY KEY,
  deployment_id uuid NOT NULL,
  site_id uuid NOT NULL,
  registered_site_key varchar(40),
  request_origin varchar(200) NOT NULL,
  measurement_id varchar(22) NOT NULL CHECK (measurement_id ~ '^G-[A-Z0-9]{4,20}$'),
  user_id text NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
  organization_id text NOT NULL REFERENCES public.organization(id) ON DELETE CASCADE,
  checkout_kind varchar(20) NOT NULL CHECK (checkout_kind IN ('subscription','token_pack','store_order')),
  checkout_id uuid NOT NULL,
  created_at timestamp NOT NULL,
  UNIQUE (deployment_id, checkout_kind, checkout_id)
);
CREATE INDEX saas_checkout_analytics_origins_user_idx ON public.saas_checkout_analytics_origins(user_id);
CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE
  ON public.saas_checkout_analytics_origins FOR EACH ROW
  EXECUTE FUNCTION public.indigo_guard_owned_write('user_id', '', '', 'content');
CREATE FUNCTION public.indigo_checkout_analytics_origin_immutable() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'Checkout analytics origin is immutable';
  END IF;
  RETURN NEW;
END;
$body$;
CREATE TRIGGER indigo_checkout_analytics_origin_immutable BEFORE UPDATE
  ON public.saas_checkout_analytics_origins FOR EACH ROW
  EXECUTE FUNCTION public.indigo_checkout_analytics_origin_immutable();
