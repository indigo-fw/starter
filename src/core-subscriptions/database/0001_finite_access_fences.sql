DO $finite_access_fences$
DECLARE table_name text; mode text; definition text; enabled text; expected text;
BEGIN
  FOR table_name, mode IN SELECT * FROM (VALUES ('saas_finite_plan_access','content'),('saas_billing_continuity','settlement')) AS owned(table_name,mode) LOOP
    expected := format('CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write(''user_id'', '''', '''', %L)', table_name, mode);
    SELECT pg_get_triggerdef(t.oid),t.tgenabled::text INTO definition,enabled
      FROM pg_trigger t WHERE t.tgrelid=format('public.%I',table_name)::regclass AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal;
    IF definition IS NULL THEN
      EXECUTE format('CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_owned_write(''user_id'', '''', '''', %L)', table_name, mode);
      SELECT pg_get_triggerdef(t.oid),t.tgenabled::text INTO definition,enabled
        FROM pg_trigger t WHERE t.tgrelid=format('public.%I',table_name)::regclass AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal;
    END IF;
    IF definition IS DISTINCT FROM expected OR enabled IS DISTINCT FROM 'O' THEN
      RAISE EXCEPTION 'Module invariant requires explicit upgrade: %.indigo_user_write_fence', table_name;
    END IF;
  END LOOP;
END;
$finite_access_fences$;

DO $finite_access_successor_install$
DECLARE function_name text; body text; installed record; definition text; enabled text; expected text;
BEGIN
  FOR function_name,body IN SELECT * FROM (VALUES
  ('indigo_finite_access_successor', $successor_body$
DECLARE effective_start timestamp; deadline timestamp;
BEGIN
  IF TG_OP='UPDATE' AND NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
    RAISE EXCEPTION 'Native subscription ownership cannot be reassigned';
  END IF;
  IF NEW.status NOT IN ('active','past_due','trialing') THEN RETURN NEW; END IF;
  effective_start := coalesce(NEW.current_period_start,NEW.created_at);
  IF NEW.current_period_end IS NOT NULL AND NEW.current_period_end<=effective_start THEN RETURN NEW; END IF;
  IF NEW.status='trialing' THEN deadline:=least(NEW.trial_end,NEW.current_period_end);
  ELSE deadline:=greatest(NEW.current_period_end,NEW.grace_period_ends_at); END IF;
  IF deadline IS NULL OR deadline<=effective_start THEN RETURN NEW; END IF;
  PERFORM id FROM public.organization WHERE id=NEW.organization_id FOR NO KEY UPDATE;
  UPDATE public.saas_finite_plan_access
    SET native_successor_at=greatest(valid_from,effective_start),native_successor_id=NEW.id::uuid
    WHERE organization_id=NEW.organization_id
      AND (native_successor_at IS NULL OR native_successor_at>greatest(valid_from,effective_start));
  RETURN NEW;
END;
$successor_body$),
  ('indigo_finite_access_successor_guard', $successor_guard_body$
BEGIN
  IF OLD.native_successor_at IS NOT NULL AND
    (NEW.native_successor_at IS NULL OR NEW.native_successor_at>OLD.native_successor_at OR
     (NEW.native_successor_at=OLD.native_successor_at AND NEW.native_successor_id IS DISTINCT FROM OLD.native_successor_id)) THEN
    RAISE EXCEPTION 'Finite access native successor evidence cannot be cleared or delayed';
  END IF;
  RETURN NEW;
END;
$successor_guard_body$)) AS functions(function_name,body) LOOP
    IF to_regprocedure(format('public.%I()',function_name)) IS NULL THEN
      EXECUTE format('CREATE FUNCTION public.%I() RETURNS trigger LANGUAGE plpgsql AS %L',function_name,body);
    END IF;
    SELECT p.prosrc,p.prorettype,p.prosecdef,p.proconfig,p.provolatile,p.proisstrict,p.proparallel,p.proleakproof,p.prokind,l.lanname INTO installed
      FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang WHERE p.oid=to_regprocedure(format('public.%I()',function_name));
    IF installed.prosrc IS DISTINCT FROM body OR installed.prorettype IS DISTINCT FROM 'trigger'::regtype::oid
      OR installed.prosecdef IS DISTINCT FROM false OR installed.proconfig IS NOT NULL
      OR installed.provolatile IS DISTINCT FROM 'v' OR installed.proisstrict IS DISTINCT FROM false
      OR installed.proparallel IS DISTINCT FROM 'u' OR installed.proleakproof IS DISTINCT FROM false
      OR installed.prokind IS DISTINCT FROM 'f' OR installed.lanname IS DISTINCT FROM 'plpgsql' THEN
      RAISE EXCEPTION 'Module invariant requires explicit upgrade: %',function_name;
    END IF;
  END LOOP;
  expected:='CREATE TRIGGER indigo_finite_access_successor AFTER INSERT OR UPDATE ON public.saas_subscriptions FOR EACH ROW EXECUTE FUNCTION indigo_finite_access_successor()';
  SELECT pg_get_triggerdef(t.oid),t.tgenabled::text INTO definition,enabled FROM pg_trigger t WHERE t.tgrelid='public.saas_subscriptions'::regclass AND t.tgname='indigo_finite_access_successor' AND NOT t.tgisinternal;
  IF definition IS NULL THEN
    CREATE TRIGGER indigo_finite_access_successor AFTER INSERT OR UPDATE ON public.saas_subscriptions FOR EACH ROW EXECUTE FUNCTION public.indigo_finite_access_successor();
    SELECT pg_get_triggerdef(t.oid),t.tgenabled::text INTO definition,enabled FROM pg_trigger t WHERE t.tgrelid='public.saas_subscriptions'::regclass AND t.tgname='indigo_finite_access_successor' AND NOT t.tgisinternal;
  END IF;
  IF definition IS DISTINCT FROM expected OR enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant requires explicit upgrade: saas_subscriptions.indigo_finite_access_successor'; END IF;
  expected:='CREATE TRIGGER indigo_finite_access_successor_guard BEFORE UPDATE ON public.saas_finite_plan_access FOR EACH ROW EXECUTE FUNCTION indigo_finite_access_successor_guard()';
  SELECT pg_get_triggerdef(t.oid),t.tgenabled::text INTO definition,enabled FROM pg_trigger t WHERE t.tgrelid='public.saas_finite_plan_access'::regclass AND t.tgname='indigo_finite_access_successor_guard' AND NOT t.tgisinternal;
  IF definition IS NULL THEN
    CREATE TRIGGER indigo_finite_access_successor_guard BEFORE UPDATE ON public.saas_finite_plan_access FOR EACH ROW EXECUTE FUNCTION public.indigo_finite_access_successor_guard();
    SELECT pg_get_triggerdef(t.oid),t.tgenabled::text INTO definition,enabled FROM pg_trigger t WHERE t.tgrelid='public.saas_finite_plan_access'::regclass AND t.tgname='indigo_finite_access_successor_guard' AND NOT t.tgisinternal;
  END IF;
  IF definition IS DISTINCT FROM expected OR enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant requires explicit upgrade: saas_finite_plan_access.indigo_finite_access_successor_guard'; END IF;
END;
$finite_access_successor_install$;
