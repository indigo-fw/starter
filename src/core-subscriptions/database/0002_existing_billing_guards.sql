DO $existing_billing_install$
DECLARE installed record; body text; definition text; enabled text;
BEGIN
  body := $guard$
DECLARE hold public.saas_billing_continuity%ROWTYPE;
BEGIN
  SELECT * INTO hold FROM public.saas_billing_continuity WHERE id=NEW.continuity_id FOR SHARE;
  IF NOT FOUND OR NEW.organization_id IS DISTINCT FROM hold.organization_id OR NEW.evidence_sha256 IS DISTINCT FROM hold.evidence_sha256 THEN
    RAISE EXCEPTION 'Existing cancellation ownership evidence changed';
  END IF;
  IF NEW.user_id IS DISTINCT FROM hold.user_id AND NOT (TG_OP='UPDATE' AND NEW.user_id IS NULL AND OLD.user_id=hold.user_id AND EXISTS(SELECT 1 FROM public.cms_user_write_fences WHERE user_id=OLD.user_id AND blocked_at IS NOT NULL LIMIT 1)) THEN
    RAISE EXCEPTION 'Existing cancellation personal owner changed';
  END IF;
  IF TG_OP='UPDATE' AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.continuity_id IS DISTINCT FROM OLD.continuity_id OR NEW.organization_id IS DISTINCT FROM OLD.organization_id OR NEW.evidence_sha256 IS DISTINCT FROM OLD.evidence_sha256 OR (OLD.state='confirmed' AND NEW.state<>'confirmed')) THEN
    RAISE EXCEPTION 'Existing cancellation identity and confirmation cannot be replaced';
  END IF;
  RETURN NEW;
END;
$guard$;
  IF to_regprocedure('public.indigo_existing_cancellation_guard()') IS NULL THEN
    EXECUTE format('CREATE FUNCTION public.indigo_existing_cancellation_guard() RETURNS trigger LANGUAGE plpgsql AS %L',body);
  END IF;
  SELECT p.prosrc,p.prorettype,p.prosecdef,p.proconfig,p.provolatile,p.proisstrict,p.proparallel,p.proleakproof,p.prokind,l.lanname INTO installed FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang WHERE p.oid=to_regprocedure('public.indigo_existing_cancellation_guard()');
  IF installed.prosrc IS DISTINCT FROM body OR installed.prorettype IS DISTINCT FROM 'trigger'::regtype::oid OR installed.prosecdef IS DISTINCT FROM false OR installed.proconfig IS NOT NULL OR installed.provolatile IS DISTINCT FROM 'v' OR installed.proisstrict IS DISTINCT FROM false OR installed.proparallel IS DISTINCT FROM 'u' OR installed.proleakproof IS DISTINCT FROM false OR installed.prokind IS DISTINCT FROM 'f' OR installed.lanname IS DISTINCT FROM 'plpgsql' THEN RAISE EXCEPTION 'Module invariant requires explicit upgrade: indigo_existing_cancellation_guard'; END IF;
  SELECT pg_get_triggerdef(t.oid),t.tgenabled::text INTO definition,enabled FROM pg_trigger t WHERE t.tgrelid='public.saas_existing_cancellations'::regclass AND t.tgname='indigo_existing_cancellation_guard' AND NOT t.tgisinternal;
  IF definition IS NULL THEN
    CREATE TRIGGER indigo_existing_cancellation_guard BEFORE INSERT OR UPDATE ON public.saas_existing_cancellations FOR EACH ROW EXECUTE FUNCTION public.indigo_existing_cancellation_guard();
    SELECT pg_get_triggerdef(t.oid),t.tgenabled::text INTO definition,enabled FROM pg_trigger t WHERE t.tgrelid='public.saas_existing_cancellations'::regclass AND t.tgname='indigo_existing_cancellation_guard' AND NOT t.tgisinternal;
  END IF;
  IF definition IS DISTINCT FROM 'CREATE TRIGGER indigo_existing_cancellation_guard BEFORE INSERT OR UPDATE ON public.saas_existing_cancellations FOR EACH ROW EXECUTE FUNCTION indigo_existing_cancellation_guard()' OR enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant requires explicit upgrade: saas_existing_cancellations.indigo_existing_cancellation_guard'; END IF;
  SELECT pg_get_triggerdef(t.oid),t.tgenabled::text INTO definition,enabled FROM pg_trigger t WHERE t.tgrelid='public.saas_existing_cancellations'::regclass AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal;
  IF definition IS NULL THEN
    CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.saas_existing_cancellations FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_owned_write('user_id', '', '', 'settlement');
    SELECT pg_get_triggerdef(t.oid),t.tgenabled::text INTO definition,enabled FROM pg_trigger t WHERE t.tgrelid='public.saas_existing_cancellations'::regclass AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal;
  END IF;
  IF definition IS DISTINCT FROM 'CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.saas_existing_cancellations FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write(''user_id'', '''', '''', ''settlement'')' OR enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant requires explicit upgrade: saas_existing_cancellations.indigo_user_write_fence'; END IF;
END;
$existing_billing_install$;
