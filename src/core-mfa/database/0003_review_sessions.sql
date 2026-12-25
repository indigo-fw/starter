-- A browser authenticated before or during a hold must never gain access
-- simply because an operator has finished reviewing an imported account.
CREATE OR REPLACE FUNCTION public.indigo_mfa_review_changed() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE subject text;
BEGIN
 IF TG_OP='UPDATE' AND (OLD.user_id, OLD.disposition) IS NOT DISTINCT FROM
    (NEW.user_id, NEW.disposition) THEN RETURN NULL; END IF;
 FOR subject IN SELECT id FROM public."user"
   WHERE id IN (CASE WHEN TG_OP <> 'INSERT' THEN OLD.user_id END,
                CASE WHEN TG_OP <> 'DELETE' THEN NEW.user_id END)
   ORDER BY id FOR UPDATE
 LOOP
   PERFORM public.indigo_mfa_revoke(subject);
   DELETE FROM public.session WHERE user_id = subject;
 END LOOP;
 RETURN NULL;
END
$$;
