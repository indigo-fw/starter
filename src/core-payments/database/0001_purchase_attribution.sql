CREATE TABLE public.saas_purchase_analytics_consents (
  id uuid PRIMARY KEY,
  deployment_id uuid NOT NULL,
  site_id uuid NOT NULL,
  user_id text NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
  measurement_id varchar(22) NOT NULL CHECK (measurement_id ~ '^G-[A-Z0-9]{4,20}$'),
  revision uuid NOT NULL UNIQUE,
  last_command_id uuid NOT NULL,
  command_sha256 varchar(64) NOT NULL CHECK (command_sha256 ~ '^[a-f0-9]{64}$'),
  status varchar(10) NOT NULL CHECK (status IN ('granted','denied')),
  policy_sha256 varchar(64) NOT NULL CHECK (policy_sha256 ~ '^[a-f0-9]{64}$'),
  decided_at timestamp NOT NULL,
  UNIQUE (deployment_id, site_id, user_id),
  UNIQUE (id, deployment_id, site_id, user_id, measurement_id, revision, policy_sha256)
);

CREATE TABLE public.saas_purchase_attributions (
  id uuid PRIMARY KEY,
  deployment_id uuid NOT NULL,
  site_id uuid NOT NULL,
  user_id text NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
  organization_id text NOT NULL REFERENCES public.organization(id) ON DELETE CASCADE,
  measurement_id varchar(22) NOT NULL CHECK (measurement_id ~ '^G-[A-Z0-9]{4,20}$'),
  checkout_kind varchar(20) NOT NULL CHECK (checkout_kind IN ('subscription','token_pack','store_order')),
  checkout_id uuid NOT NULL,
  consent_id uuid NOT NULL,
  consent_revision uuid NOT NULL,
  policy_sha256 varchar(64) NOT NULL CHECK (policy_sha256 ~ '^[a-f0-9]{64}$'),
  client_id varchar(41) NOT NULL CHECK (client_id ~ '^[1-9][0-9]{0,19}\.[1-9][0-9]{0,19}$'),
  session_id varchar(16) NOT NULL CHECK (session_id ~ '^[1-9][0-9]{0,15}$'),
  captured_at timestamp NOT NULL,
  expires_at timestamp NOT NULL CHECK (expires_at > captured_at AND expires_at <= captured_at + interval '24 hours'),
  native_payment_id uuid,
  payment_kind varchar(20),
  bound_at timestamp,
  CHECK ((native_payment_id IS NULL AND payment_kind IS NULL AND bound_at IS NULL)
    OR (native_payment_id IS NOT NULL AND payment_kind IS NOT NULL AND bound_at IS NOT NULL
      AND payment_kind = checkout_kind AND bound_at >= captured_at)),
  UNIQUE (deployment_id, checkout_kind, checkout_id),
  FOREIGN KEY (consent_id, deployment_id, site_id, user_id, measurement_id, consent_revision, policy_sha256)
    REFERENCES public.saas_purchase_analytics_consents(id, deployment_id, site_id, user_id, measurement_id, revision, policy_sha256)
    ON DELETE CASCADE
);
CREATE UNIQUE INDEX saas_purchase_attribution_charge_idx
  ON public.saas_purchase_attributions(deployment_id, payment_kind, native_payment_id)
  WHERE native_payment_id IS NOT NULL;
CREATE INDEX saas_purchase_attribution_owner_idx ON public.saas_purchase_attributions(user_id, captured_at);
CREATE INDEX saas_purchase_attribution_expiry_idx ON public.saas_purchase_attributions(expires_at);

CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE
  ON public.saas_purchase_analytics_consents FOR EACH ROW
  EXECUTE FUNCTION public.indigo_guard_owned_write('user_id', '', '', 'content');
CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE
  ON public.saas_purchase_attributions FOR EACH ROW
  EXECUTE FUNCTION public.indigo_guard_owned_write('user_id', '', '', 'content');

CREATE FUNCTION public.indigo_purchase_consent_identity() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF ROW(NEW.id,NEW.deployment_id,NEW.site_id,NEW.user_id)
    IS DISTINCT FROM ROW(OLD.id,OLD.deployment_id,OLD.site_id,OLD.user_id) THEN
    RAISE EXCEPTION 'Purchase consent identity is immutable';
  END IF;
  IF (NEW.revision = OLD.revision AND ROW(NEW.last_command_id,NEW.command_sha256,NEW.status,
      NEW.policy_sha256,NEW.measurement_id,NEW.decided_at) IS DISTINCT FROM
      ROW(OLD.last_command_id,OLD.command_sha256,OLD.status,OLD.policy_sha256,OLD.measurement_id,OLD.decided_at))
    OR (NEW.revision <> OLD.revision AND (NEW.last_command_id = OLD.last_command_id OR NEW.decided_at < OLD.decided_at)) THEN
    RAISE EXCEPTION 'Purchase consent revision is immutable';
  END IF;
  RETURN NEW;
END;
$body$;
CREATE TRIGGER indigo_purchase_consent_identity BEFORE UPDATE
  ON public.saas_purchase_analytics_consents FOR EACH ROW
  EXECUTE FUNCTION public.indigo_purchase_consent_identity();

CREATE FUNCTION public.indigo_purchase_attribution_identity() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF ROW(NEW.id,NEW.deployment_id,NEW.site_id,NEW.user_id,NEW.organization_id,
    NEW.measurement_id,NEW.checkout_kind,NEW.checkout_id,NEW.consent_id,
    NEW.consent_revision,NEW.policy_sha256,NEW.client_id,NEW.session_id,NEW.captured_at,NEW.expires_at)
    IS DISTINCT FROM ROW(OLD.id,OLD.deployment_id,OLD.site_id,OLD.user_id,OLD.organization_id,
    OLD.measurement_id,OLD.checkout_kind,OLD.checkout_id,OLD.consent_id,
    OLD.consent_revision,OLD.policy_sha256,OLD.client_id,OLD.session_id,OLD.captured_at,OLD.expires_at)
    OR (OLD.native_payment_id IS NOT NULL AND ROW(NEW.native_payment_id,NEW.payment_kind,NEW.bound_at)
      IS DISTINCT FROM ROW(OLD.native_payment_id,OLD.payment_kind,OLD.bound_at)) THEN
    RAISE EXCEPTION 'Purchase attribution identity is immutable';
  END IF;
  RETURN NEW;
END;
$body$;
CREATE TRIGGER indigo_purchase_attribution_identity BEFORE UPDATE
  ON public.saas_purchase_attributions FOR EACH ROW
  EXECUTE FUNCTION public.indigo_purchase_attribution_identity();
