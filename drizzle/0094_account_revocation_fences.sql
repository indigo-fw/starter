-- These rows survive a soft deletion unless explicitly revoked. Serialize late writes
-- with the same account fence used by sessions, access tokens and credentials.
CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.oauth_application
  FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_owned_write('user_id', '', '', 'content');
--> statement-breakpoint
CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.invitation
  FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_owned_write('inviter_id', '', '', 'content');
--> statement-breakpoint
-- Verification also stores unrelated provider state. Only password resets bind
-- the value column to a user identifier. Check both sides of any reassignment.
CREATE FUNCTION public.indigo_guard_reset_owner() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.identifier LIKE 'reset-password:%' THEN
    PERFORM public.indigo_assert_user_writable(OLD.value);
  END IF;
  IF NEW.identifier LIKE 'reset-password:%' THEN
    PERFORM public.indigo_assert_user_writable(NEW.value);
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER indigo_reset_owner_fence BEFORE INSERT OR UPDATE ON public.verification
  FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_reset_owner();
