-- Owner locks serialize all factor operations. Session grants disappear on logout.
CREATE TABLE public.indigo_mfa_factor (
 user_id text PRIMARY KEY REFERENCES public."user"(id) ON DELETE CASCADE,
 secret text, last_step bigint, recovering boolean NOT NULL DEFAULT false,
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 10),
 window_start timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK ((secret IS NULL) = (last_step IS NULL)),
 CHECK (NOT recovering OR secret IS NOT NULL)
);
--> statement-breakpoint
-- Imported identities stay locked until an independent source check permits access.
CREATE TABLE public.indigo_mfa_import (
 user_id text PRIMARY KEY REFERENCES public."user"(id) ON DELETE CASCADE,
 disposition text NOT NULL CHECK(disposition IN ('clear','hold','reverified'))
);
--> statement-breakpoint
CREATE TABLE public.indigo_mfa_grant (
 session_id text PRIMARY KEY REFERENCES public.session(id) ON DELETE CASCADE,
 user_id text NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
 purpose text NOT NULL CHECK(purpose IN ('primary','verified','replace')),
 issued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX indigo_mfa_grant_owner ON public.indigo_mfa_grant(user_id);
--> statement-breakpoint
CREATE TABLE public.indigo_mfa_pending (
 user_id text NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
 purpose text NOT NULL CHECK(purpose IN ('setup','register','authenticate')),
 session_id text NOT NULL REFERENCES public.session(id) ON DELETE CASCADE,
 origin text NOT NULL, value text NOT NULL, expires_at timestamptz NOT NULL,
 PRIMARY KEY(user_id,purpose)
);
CREATE INDEX indigo_mfa_pending_session ON public.indigo_mfa_pending(session_id);
--> statement-breakpoint
CREATE TABLE public.indigo_mfa_recovery (
 user_id text NOT NULL REFERENCES public.indigo_mfa_factor(user_id) ON DELETE CASCADE,
 digest char(64) NOT NULL, PRIMARY KEY(user_id,digest)
);
CREATE TABLE public.indigo_mfa_device (
 user_id text NOT NULL REFERENCES public.indigo_mfa_factor(user_id) ON DELETE CASCADE,
 digest char(64) NOT NULL, expires_at timestamptz NOT NULL,
 PRIMARY KEY(user_id,digest)
);
CREATE TABLE public.indigo_mfa_passkey (
 id text PRIMARY KEY, user_id text NOT NULL REFERENCES public.indigo_mfa_factor(user_id) ON DELETE CASCADE,
 rp text NOT NULL, public_key text NOT NULL, counter bigint NOT NULL CHECK(counter >= 0),
 label varchar(60) NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX indigo_mfa_key_owner ON public.indigo_mfa_passkey(user_id,rp);
--> statement-breakpoint
CREATE TABLE public.indigo_mfa_event (
 user_id text NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
 action varchar(40) NOT NULL, occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX indigo_mfa_events_owner ON public.indigo_mfa_event(user_id,occurred_at);
--> statement-breakpoint
CREATE FUNCTION public.indigo_mfa_revoke(subject text) RETURNS void
 LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
 DELETE FROM public.indigo_mfa_grant WHERE user_id = subject;
 DELETE FROM public.indigo_mfa_pending WHERE user_id = subject;
 DELETE FROM public.indigo_mfa_device WHERE user_id = subject;
END
$$;
--> statement-breakpoint
CREATE FUNCTION public.indigo_mfa_account_changed() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE subject text;
BEGIN
 IF TG_OP='UPDATE' AND (OLD.password,OLD.provider_id,OLD.account_id,OLD.user_id)
    IS NOT DISTINCT FROM (NEW.password,NEW.provider_id,NEW.account_id,NEW.user_id) THEN RETURN NULL; END IF;
 FOR subject IN SELECT id FROM public."user"
   WHERE id IN (CASE WHEN TG_OP <> 'INSERT' THEN OLD.user_id END,
                CASE WHEN TG_OP <> 'DELETE' THEN NEW.user_id END)
   ORDER BY id FOR UPDATE
 LOOP
   PERFORM public.indigo_mfa_revoke(subject);
 END LOOP;
 RETURN NULL;
END
$$;
CREATE TRIGGER indigo_mfa_account_changed AFTER INSERT OR UPDATE OR DELETE ON public.account
 FOR EACH ROW EXECUTE FUNCTION public.indigo_mfa_account_changed();
--> statement-breakpoint
CREATE FUNCTION public.indigo_mfa_identity_changed() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
 PERFORM public.indigo_mfa_revoke(OLD.id);
 RETURN NULL;
END
$$;
CREATE TRIGGER indigo_mfa_identity_changed AFTER UPDATE ON public."user"
 FOR EACH ROW WHEN ((OLD.role,OLD.email,OLD.banned,OLD.is_anonymous,OLD.identity_origin)
 IS DISTINCT FROM (NEW.role,NEW.email,NEW.banned,NEW.is_anonymous,NEW.identity_origin))
 EXECUTE FUNCTION public.indigo_mfa_identity_changed();
