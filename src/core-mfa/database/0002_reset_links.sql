-- Only password reset proofs use this identifier prefix and the user UUID as value.
CREATE INDEX indigo_mfa_reset_owner ON public.verification(value)
 WHERE identifier LIKE 'reset-password:%';
--> statement-breakpoint
-- Existing credential, email, role, ban and factor revocations use this function.
CREATE OR REPLACE FUNCTION public.indigo_mfa_revoke(subject text) RETURNS void
 LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
 DELETE FROM public.indigo_mfa_grant WHERE user_id = subject;
 DELETE FROM public.indigo_mfa_pending WHERE user_id = subject;
 DELETE FROM public.indigo_mfa_device WHERE user_id = subject;
 DELETE FROM public.verification WHERE value = subject AND identifier LIKE 'reset-password:%';
END
$$;
--> statement-breakpoint
CREATE FUNCTION public.indigo_mfa_review_changed() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
 IF TG_OP='UPDATE' AND (OLD.user_id, OLD.disposition) IS NOT DISTINCT FROM
    (NEW.user_id, NEW.disposition) THEN RETURN NULL; END IF;
 IF TG_OP <> 'INSERT' THEN
   PERFORM public.indigo_mfa_revoke(OLD.user_id);
 END IF;
 IF TG_OP='INSERT' OR (TG_OP='UPDATE' AND OLD.user_id IS DISTINCT FROM NEW.user_id) THEN
   PERFORM public.indigo_mfa_revoke(NEW.user_id);
 END IF;
 RETURN NULL;
END
$$;
CREATE TRIGGER indigo_mfa_review_changed AFTER INSERT OR UPDATE OR DELETE ON public.indigo_mfa_import
 FOR EACH ROW EXECUTE FUNCTION public.indigo_mfa_review_changed();
