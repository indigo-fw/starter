-- Additive lifecycle safeguard. Existing stamps and identities are never inferred or rewritten.
CREATE FUNCTION public.indigo_guard_user_lifecycle()
RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  IF TG_OP = 'UPDATE' AND
    ROW(NEW.identity_origin, NEW.is_anonymous, NEW.registered_at, NEW.registration_id)
    IS DISTINCT FROM ROW(OLD.identity_origin, OLD.is_anonymous, OLD.registered_at, OLD.registration_id) THEN
    IF current_setting('indigo.erasure_subject', true) = OLD.id AND
       NEW.identity_origin IS NULL AND NEW.is_anonymous IS NULL AND
       NEW.registered_at IS NULL AND NEW.registration_id IS NULL AND
       EXISTS (SELECT 1 FROM public.cms_user_write_fences WHERE user_id = OLD.id AND blocked_at IS NOT NULL) THEN
      RETURN NEW;
    END IF;
    IF OLD.identity_origin IS NULL THEN
      IF NEW.identity_origin IS DISTINCT FROM 'imported' THEN
        RAISE EXCEPTION 'An existing account requires verified import lifecycle evidence' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.identity_origin IS DISTINCT FROM OLD.identity_origin OR
          NOT (OLD.is_anonymous IS TRUE AND NEW.is_anonymous IS FALSE AND
               OLD.registered_at IS NULL AND OLD.registration_id IS NULL AND
               NEW.registered_at IS NOT NULL AND NEW.registration_id IS NOT NULL) THEN
      RAISE EXCEPTION 'The first account registration is immutable' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.registered_at IS NOT NULL AND NEW.registered_at > (clock_timestamp() AT TIME ZONE 'UTC') THEN
    RAISE EXCEPTION 'Account registration cannot be in the future' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE TRIGGER indigo_user_lifecycle_guard
BEFORE INSERT OR UPDATE ON public."user"
FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_user_lifecycle();
