-- New module installs do not replay the application-specific Drizzle history.
-- Adopt its exact enabled guards, create missing guards, and reject drift.
DO $install$
DECLARE
  prior_path text := pg_catalog.current_setting('search_path');
  spec record;
  expected text;
  actual text;
  enabled "char";
  reset_definition CONSTANT text := $ddl$CREATE OR REPLACE FUNCTION public.indigo_guard_reset_owner()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.identifier LIKE 'reset-password:%' THEN
    PERFORM public.indigo_assert_user_writable(OLD.value);
  END IF;
  IF NEW.identifier LIKE 'reset-password:%' THEN
    PERFORM public.indigo_assert_user_writable(NEW.value);
  END IF;
  RETURN NEW;
END;
$function$
$ddl$;
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', true);
  IF to_regprocedure('public.indigo_guard_reset_owner()') IS NULL THEN
    EXECUTE replace(reset_definition, 'CREATE OR REPLACE FUNCTION', 'CREATE FUNCTION');
  END IF;
  SELECT pg_get_functiondef('public.indigo_guard_reset_owner()'::regprocedure) INTO actual;
  IF replace(actual, E'\r\n', E'\n') IS DISTINCT FROM reset_definition THEN
    RAISE EXCEPTION 'Conflicting account guard function: indigo_guard_reset_owner';
  END IF;

  FOR spec IN SELECT * FROM (VALUES
    ('oauth_application', 'indigo_user_write_fence', $call$indigo_guard_owned_write('user_id', '', '', 'content')$call$),
    ('invitation', 'indigo_user_write_fence', $call$indigo_guard_owned_write('inviter_id', '', '', 'content')$call$),
    ('verification', 'indigo_reset_owner_fence', 'indigo_guard_reset_owner()')
  ) AS guards(relation_name, trigger_name, guard_call)
  LOOP
    expected := format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION %s',
                       spec.trigger_name, spec.relation_name, spec.guard_call);
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger WHERE tgrelid = ('public.' || spec.relation_name)::regclass AND tgname = spec.trigger_name
    ) THEN
      EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.%s',
                     spec.trigger_name, spec.relation_name, spec.guard_call);
    END IF;
    SELECT pg_get_triggerdef(oid), tgenabled INTO actual, enabled
    FROM pg_trigger WHERE tgrelid = ('public.' || spec.relation_name)::regclass AND tgname = spec.trigger_name;
    IF actual IS DISTINCT FROM expected OR enabled IS DISTINCT FROM 'O' THEN
      RAISE EXCEPTION 'Conflicting or disabled account guard on %', spec.relation_name;
    END IF;
  END LOOP;
  PERFORM pg_catalog.set_config('search_path', prior_path, true);
END;
$install$;
