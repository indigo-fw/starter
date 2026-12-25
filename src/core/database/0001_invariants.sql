-- Immutable module-owned database invariants. Existing matching objects are adopted; conflicting objects require an explicit upgrade.
DO $indigo_bootstrap_a44c2087408e00ae$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='indigo_assert_user_writable' AND pg_get_function_identity_arguments(p.oid)='subject_id text' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE E'CREATE OR REPLACE FUNCTION public.indigo_assert_user_writable(subject_id text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$\r
DECLARE blocked timestamp;\r
BEGIN\r
  IF subject_id IS NULL OR current_setting(''indigo.erasure_subject'', true) = subject_id THEN RETURN; END IF;\r
  INSERT INTO public.cms_user_write_fences(user_id) VALUES (subject_id) ON CONFLICT DO NOTHING;\r
  SELECT blocked_at INTO blocked FROM public.cms_user_write_fences WHERE user_id = subject_id FOR SHARE;\r
  IF blocked IS NOT NULL THEN\r
    RAISE EXCEPTION ''Account data writes are disabled during erasure'' USING ERRCODE = ''23514'', CONSTRAINT = ''indigo_user_erasure_fence'';\r
  END IF;\r
END;\r
$function$
';
    SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='indigo_assert_user_writable' AND pg_get_function_identity_arguments(p.oid)='subject_id text' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM E'CREATE OR REPLACE FUNCTION public.indigo_assert_user_writable(subject_id text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$\r
DECLARE blocked timestamp;\r
BEGIN\r
  IF subject_id IS NULL OR current_setting(''indigo.erasure_subject'', true) = subject_id THEN RETURN; END IF;\r
  INSERT INTO public.cms_user_write_fences(user_id) VALUES (subject_id) ON CONFLICT DO NOTHING;\r
  SELECT blocked_at INTO blocked FROM public.cms_user_write_fences WHERE user_id = subject_id FOR SHARE;\r
  IF blocked IS NOT NULL THEN\r
    RAISE EXCEPTION ''Account data writes are disabled during erasure'' USING ERRCODE = ''23514'', CONSTRAINT = ''indigo_user_erasure_fence'';\r
  END IF;\r
END;\r
$function$
' THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: indigo_assert_user_writable';
  END IF;
  
END;$indigo_bootstrap_a44c2087408e00ae$;

--> statement-breakpoint
DO $indigo_bootstrap_afa89e27d5574108$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='indigo_guard_owned_write' AND pg_get_function_identity_arguments(p.oid)='' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE E'CREATE OR REPLACE FUNCTION public.indigo_guard_owned_write()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$\r
DECLARE next_owner text; prior_owner text; next_key text; prior_key text;\r
BEGIN\r
  next_key := to_jsonb(NEW)->>TG_ARGV[0];\r
  IF TG_OP = ''UPDATE'' THEN prior_key := to_jsonb(OLD)->>TG_ARGV[0]; END IF;\r
  IF TG_ARGV[1] = '''' THEN\r
    next_owner := next_key; prior_owner := prior_key;\r
  ELSE\r
    EXECUTE format(''SELECT %I FROM public.%I WHERE id = $1 LIMIT 1'', TG_ARGV[2], TG_ARGV[1]) INTO next_owner USING next_key;\r
    IF TG_OP = ''UPDATE'' THEN\r
      EXECUTE format(''SELECT %I FROM public.%I WHERE id = $1 LIMIT 1'', TG_ARGV[2], TG_ARGV[1]) INTO prior_owner USING prior_key;\r
    END IF;\r
  END IF;\r
  -- Existing response/voice journals must still record settlement after the fence.\r
  IF TG_OP = ''UPDATE'' AND TG_ARGV[3] = ''settlement''\r
    AND next_key IS NOT DISTINCT FROM prior_key\r
    AND next_owner IS NOT DISTINCT FROM prior_owner\r
    AND (to_jsonb(NEW)->''id'') IS NOT DISTINCT FROM (to_jsonb(OLD)->''id'')\r
    AND (to_jsonb(NEW)->''conversation_id'') IS NOT DISTINCT FROM (to_jsonb(OLD)->''conversation_id'')\r
    AND (to_jsonb(NEW)->''character_id'') IS NOT DISTINCT FROM (to_jsonb(OLD)->''character_id'')\r
    AND (to_jsonb(NEW)->''organization_id'') IS NOT DISTINCT FROM (to_jsonb(OLD)->''organization_id'')\r
    AND (to_jsonb(NEW)->''history_version'') IS NOT DISTINCT FROM (to_jsonb(OLD)->''history_version'') THEN\r
    RETURN NEW;\r
  END IF;\r
  IF TG_OP = ''UPDATE'' THEN PERFORM public.indigo_assert_user_writable(prior_owner); END IF;\r
  PERFORM public.indigo_assert_user_writable(next_owner);\r
  RETURN NEW;\r
END;\r
$function$
';
    SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='indigo_guard_owned_write' AND pg_get_function_identity_arguments(p.oid)='' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM E'CREATE OR REPLACE FUNCTION public.indigo_guard_owned_write()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$\r
DECLARE next_owner text; prior_owner text; next_key text; prior_key text;\r
BEGIN\r
  next_key := to_jsonb(NEW)->>TG_ARGV[0];\r
  IF TG_OP = ''UPDATE'' THEN prior_key := to_jsonb(OLD)->>TG_ARGV[0]; END IF;\r
  IF TG_ARGV[1] = '''' THEN\r
    next_owner := next_key; prior_owner := prior_key;\r
  ELSE\r
    EXECUTE format(''SELECT %I FROM public.%I WHERE id = $1 LIMIT 1'', TG_ARGV[2], TG_ARGV[1]) INTO next_owner USING next_key;\r
    IF TG_OP = ''UPDATE'' THEN\r
      EXECUTE format(''SELECT %I FROM public.%I WHERE id = $1 LIMIT 1'', TG_ARGV[2], TG_ARGV[1]) INTO prior_owner USING prior_key;\r
    END IF;\r
  END IF;\r
  -- Existing response/voice journals must still record settlement after the fence.\r
  IF TG_OP = ''UPDATE'' AND TG_ARGV[3] = ''settlement''\r
    AND next_key IS NOT DISTINCT FROM prior_key\r
    AND next_owner IS NOT DISTINCT FROM prior_owner\r
    AND (to_jsonb(NEW)->''id'') IS NOT DISTINCT FROM (to_jsonb(OLD)->''id'')\r
    AND (to_jsonb(NEW)->''conversation_id'') IS NOT DISTINCT FROM (to_jsonb(OLD)->''conversation_id'')\r
    AND (to_jsonb(NEW)->''character_id'') IS NOT DISTINCT FROM (to_jsonb(OLD)->''character_id'')\r
    AND (to_jsonb(NEW)->''organization_id'') IS NOT DISTINCT FROM (to_jsonb(OLD)->''organization_id'')\r
    AND (to_jsonb(NEW)->''history_version'') IS NOT DISTINCT FROM (to_jsonb(OLD)->''history_version'') THEN\r
    RETURN NEW;\r
  END IF;\r
  IF TG_OP = ''UPDATE'' THEN PERFORM public.indigo_assert_user_writable(prior_owner); END IF;\r
  PERFORM public.indigo_assert_user_writable(next_owner);\r
  RETURN NEW;\r
END;\r
$function$
' THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: indigo_guard_owned_write';
  END IF;
  
END;$indigo_bootstrap_afa89e27d5574108$;

--> statement-breakpoint
DO $indigo_bootstrap_ddc97c99dab054e1$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='indigo_install_user_write_fence' AND pg_get_function_identity_arguments(p.oid)='table_name text, key_column text, parent_table text, parent_owner text, mode text' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_ace840f0f5284623$CREATE OR REPLACE FUNCTION public.indigo_install_user_write_fence(table_name text, key_column text, parent_table text DEFAULT ''::text, parent_owner text DEFAULT ''::text, mode text DEFAULT 'content'::text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF to_regclass('public.' || quote_ident(table_name)) IS NULL THEN RETURN; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = table_name
      AND t.tgname = 'indigo_user_write_fence' AND NOT t.tgisinternal
  ) THEN RETURN; END IF;
  EXECUTE format(
    'CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write(%L, %L, %L, %L)',
    table_name, key_column, parent_table, parent_owner, mode
  );
END;
$function$
$indigo_ddl_ace840f0f5284623$;
    SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='indigo_install_user_write_fence' AND pg_get_function_identity_arguments(p.oid)='table_name text, key_column text, parent_table text, parent_owner text, mode text' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_ace840f0f5284623$CREATE OR REPLACE FUNCTION public.indigo_install_user_write_fence(table_name text, key_column text, parent_table text DEFAULT ''::text, parent_owner text DEFAULT ''::text, mode text DEFAULT 'content'::text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF to_regclass('public.' || quote_ident(table_name)) IS NULL THEN RETURN; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = table_name
      AND t.tgname = 'indigo_user_write_fence' AND NOT t.tgisinternal
  ) THEN RETURN; END IF;
  EXECUTE format(
    'CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write(%L, %L, %L, %L)',
    table_name, key_column, parent_table, parent_owner, mode
  );
END;
$function$
$indigo_expected_ace840f0f5284623$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: indigo_install_user_write_fence';
  END IF;
  
END;$indigo_bootstrap_ddc97c99dab054e1$;

--> statement-breakpoint
DO $indigo_bootstrap_21ef10d67e192cce$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='indigo_user_age_level_upgrade_only' AND pg_get_function_identity_arguments(p.oid)='' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_f37d9961b11aa2f3$CREATE OR REPLACE FUNCTION public.indigo_user_age_level_upgrade_only()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.level < OLD.level THEN
    RAISE EXCEPTION 'A verified age level cannot be lowered' USING ERRCODE = '23514', CONSTRAINT = 'cms_user_age_level_upgrade_only';
  END IF;
  RETURN NEW;
END;
$function$
$indigo_ddl_f37d9961b11aa2f3$;
    SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='indigo_user_age_level_upgrade_only' AND pg_get_function_identity_arguments(p.oid)='' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_f37d9961b11aa2f3$CREATE OR REPLACE FUNCTION public.indigo_user_age_level_upgrade_only()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.level < OLD.level THEN
    RAISE EXCEPTION 'A verified age level cannot be lowered' USING ERRCODE = '23514', CONSTRAINT = 'cms_user_age_level_upgrade_only';
  END IF;
  RETURN NEW;
END;
$function$
$indigo_expected_f37d9961b11aa2f3$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: indigo_user_age_level_upgrade_only';
  END IF;
  
END;$indigo_bootstrap_21ef10d67e192cce$;

--> statement-breakpoint
DO $indigo_bootstrap_1520a686bdd23bb9$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='account' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_b4d068b6b5d6ff2d$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.account FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_ddl_b4d068b6b5d6ff2d$;
    SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='account' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_b4d068b6b5d6ff2d$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.account FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_expected_b4d068b6b5d6ff2d$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: account.indigo_user_write_fence';
  END IF;
  SELECT t.tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='account' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_enabled; IF current_enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant is disabled or changed: account.indigo_user_write_fence'; END IF;
END;$indigo_bootstrap_1520a686bdd23bb9$;

--> statement-breakpoint
DO $indigo_bootstrap_a36d62a910ef53f1$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_age_verification_attempts' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_199d57a667763b81$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.cms_age_verification_attempts FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_ddl_199d57a667763b81$;
    SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_age_verification_attempts' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_199d57a667763b81$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.cms_age_verification_attempts FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_expected_199d57a667763b81$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_age_verification_attempts.indigo_user_write_fence';
  END IF;
  SELECT t.tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_age_verification_attempts' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_enabled; IF current_enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant is disabled or changed: cms_age_verification_attempts.indigo_user_write_fence'; END IF;
END;$indigo_bootstrap_a36d62a910ef53f1$;

--> statement-breakpoint
DO $indigo_bootstrap_c380eaa0ec935d1f$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_private_blob_claims' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_591aff332be3c7f6$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.cms_private_blob_claims FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_ddl_591aff332be3c7f6$;
    SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_private_blob_claims' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_591aff332be3c7f6$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.cms_private_blob_claims FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_expected_591aff332be3c7f6$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_private_blob_claims.indigo_user_write_fence';
  END IF;
  SELECT t.tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_private_blob_claims' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_enabled; IF current_enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant is disabled or changed: cms_private_blob_claims.indigo_user_write_fence'; END IF;
END;$indigo_bootstrap_c380eaa0ec935d1f$;

--> statement-breakpoint
DO $indigo_bootstrap_83d7117285aa4bd2$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_site_members' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_2dc792b5ce37e28a$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.cms_site_members FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_ddl_2dc792b5ce37e28a$;
    SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_site_members' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_2dc792b5ce37e28a$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.cms_site_members FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_expected_2dc792b5ce37e28a$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_site_members.indigo_user_write_fence';
  END IF;
  SELECT t.tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_site_members' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_enabled; IF current_enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant is disabled or changed: cms_site_members.indigo_user_write_fence'; END IF;
END;$indigo_bootstrap_83d7117285aa4bd2$;

--> statement-breakpoint
DO $indigo_bootstrap_bad21ea36116e0ef$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_user_age_levels' AND t.tgname='indigo_user_age_level_upgrade_only' AND NOT t.tgisinternal INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_60845ba3850cb72c$CREATE TRIGGER indigo_user_age_level_upgrade_only BEFORE UPDATE ON public.cms_user_age_levels FOR EACH ROW EXECUTE FUNCTION indigo_user_age_level_upgrade_only()$indigo_ddl_60845ba3850cb72c$;
    SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_user_age_levels' AND t.tgname='indigo_user_age_level_upgrade_only' AND NOT t.tgisinternal INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_60845ba3850cb72c$CREATE TRIGGER indigo_user_age_level_upgrade_only BEFORE UPDATE ON public.cms_user_age_levels FOR EACH ROW EXECUTE FUNCTION indigo_user_age_level_upgrade_only()$indigo_expected_60845ba3850cb72c$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_user_age_levels.indigo_user_age_level_upgrade_only';
  END IF;
  SELECT t.tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_user_age_levels' AND t.tgname='indigo_user_age_level_upgrade_only' AND NOT t.tgisinternal INTO current_enabled; IF current_enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant is disabled or changed: cms_user_age_levels.indigo_user_age_level_upgrade_only'; END IF;
END;$indigo_bootstrap_bad21ea36116e0ef$;

--> statement-breakpoint
DO $indigo_bootstrap_03310a7d5e592454$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_user_age_levels' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_8a657066c0813fe0$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.cms_user_age_levels FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_ddl_8a657066c0813fe0$;
    SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_user_age_levels' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_8a657066c0813fe0$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.cms_user_age_levels FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_expected_8a657066c0813fe0$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_user_age_levels.indigo_user_write_fence';
  END IF;
  SELECT t.tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_user_age_levels' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_enabled; IF current_enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant is disabled or changed: cms_user_age_levels.indigo_user_write_fence'; END IF;
END;$indigo_bootstrap_03310a7d5e592454$;

--> statement-breakpoint
DO $indigo_bootstrap_a24455cd1a732c25$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_user_preferences' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_e9e08aa65c3acd02$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.cms_user_preferences FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_ddl_e9e08aa65c3acd02$;
    SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_user_preferences' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_e9e08aa65c3acd02$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.cms_user_preferences FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_expected_e9e08aa65c3acd02$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_user_preferences.indigo_user_write_fence';
  END IF;
  SELECT t.tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_user_preferences' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_enabled; IF current_enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant is disabled or changed: cms_user_preferences.indigo_user_write_fence'; END IF;
END;$indigo_bootstrap_a24455cd1a732c25$;

--> statement-breakpoint
DO $indigo_bootstrap_970d7cacf01d80bb$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='oauth_access_token' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_877b6b0e0db627b6$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.oauth_access_token FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_ddl_877b6b0e0db627b6$;
    SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='oauth_access_token' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_877b6b0e0db627b6$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.oauth_access_token FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_expected_877b6b0e0db627b6$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: oauth_access_token.indigo_user_write_fence';
  END IF;
  SELECT t.tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='oauth_access_token' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_enabled; IF current_enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant is disabled or changed: oauth_access_token.indigo_user_write_fence'; END IF;
END;$indigo_bootstrap_970d7cacf01d80bb$;

--> statement-breakpoint
DO $indigo_bootstrap_365b2e2f0d30d3af$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='oauth_consent' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_e129a65571b8cede$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.oauth_consent FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_ddl_e129a65571b8cede$;
    SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='oauth_consent' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_e129a65571b8cede$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.oauth_consent FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_expected_e129a65571b8cede$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: oauth_consent.indigo_user_write_fence';
  END IF;
  SELECT t.tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='oauth_consent' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_enabled; IF current_enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant is disabled or changed: oauth_consent.indigo_user_write_fence'; END IF;
END;$indigo_bootstrap_365b2e2f0d30d3af$;

--> statement-breakpoint
DO $indigo_bootstrap_e520a2c4bd3715cf$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='session' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_07637197611499a2$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.session FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_ddl_07637197611499a2$;
    SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='session' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_07637197611499a2$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.session FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content')$indigo_expected_07637197611499a2$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: session.indigo_user_write_fence';
  END IF;
  SELECT t.tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='session' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_enabled; IF current_enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant is disabled or changed: session.indigo_user_write_fence'; END IF;
END;$indigo_bootstrap_e520a2c4bd3715cf$;

--> statement-breakpoint
DO $indigo_bootstrap_c53d0bb22f18d0f3$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='user' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_9659aff79cb63de6$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public."user" FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('id', '', '', 'content')$indigo_ddl_9659aff79cb63de6$;
    SELECT pg_get_triggerdef(t.oid,false) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='user' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_9659aff79cb63de6$CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public."user" FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('id', '', '', 'content')$indigo_expected_9659aff79cb63de6$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: user.indigo_user_write_fence';
  END IF;
  SELECT t.tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='user' AND t.tgname='indigo_user_write_fence' AND NOT t.tgisinternal INTO current_enabled; IF current_enabled IS DISTINCT FROM 'O' THEN RAISE EXCEPTION 'Module invariant is disabled or changed: user.indigo_user_write_fence'; END IF;
END;$indigo_bootstrap_c53d0bb22f18d0f3$;

--> statement-breakpoint
DO $indigo_bootstrap_d6cacc08e9a65140$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_constraintdef(con.oid,false) FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_age_verification_attempts' AND con.conname='cms_age_verification_complete' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_44cfd2640ac654ff$ALTER TABLE public."cms_age_verification_attempts" ADD CONSTRAINT "cms_age_verification_complete" CHECK ((((status)::text <> 'complete'::text) OR ((level IS NOT NULL) AND (verified_at IS NOT NULL) AND (session_id IS NOT NULL))))$indigo_ddl_44cfd2640ac654ff$;
    SELECT pg_get_constraintdef(con.oid,false) FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_age_verification_attempts' AND con.conname='cms_age_verification_complete' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_8675d615144f925c$CHECK ((((status)::text <> 'complete'::text) OR ((level IS NOT NULL) AND (verified_at IS NOT NULL) AND (session_id IS NOT NULL))))$indigo_expected_8675d615144f925c$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_age_verification_attempts.cms_age_verification_complete';
  END IF;
  
END;$indigo_bootstrap_d6cacc08e9a65140$;

--> statement-breakpoint
DO $indigo_bootstrap_db926288401adbe7$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_constraintdef(con.oid,false) FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_age_verification_attempts' AND con.conname='cms_age_verification_level' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_5b99135fda7d3ed3$ALTER TABLE public."cms_age_verification_attempts" ADD CONSTRAINT "cms_age_verification_level" CHECK (((level IS NULL) OR ((level >= 1) AND (level <= 100))))$indigo_ddl_5b99135fda7d3ed3$;
    SELECT pg_get_constraintdef(con.oid,false) FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_age_verification_attempts' AND con.conname='cms_age_verification_level' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_1c87d1d31390d841$CHECK (((level IS NULL) OR ((level >= 1) AND (level <= 100))))$indigo_expected_1c87d1d31390d841$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_age_verification_attempts.cms_age_verification_level';
  END IF;
  
END;$indigo_bootstrap_db926288401adbe7$;

--> statement-breakpoint
DO $indigo_bootstrap_57a22fd4deeeffa4$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_constraintdef(con.oid,false) FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_age_verification_attempts' AND con.conname='cms_age_verification_status' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_87968996234482d1$ALTER TABLE public."cms_age_verification_attempts" ADD CONSTRAINT "cms_age_verification_status" CHECK (((status)::text = ANY ((ARRAY['creating'::character varying, 'pending'::character varying, 'in_progress'::character varying, 'complete'::character varying, 'fail'::character varying, 'expired'::character varying, 'error'::character varying])::text[])))$indigo_ddl_87968996234482d1$;
    SELECT pg_get_constraintdef(con.oid,false) FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_age_verification_attempts' AND con.conname='cms_age_verification_status' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_5ae1a68f55eba87d$CHECK (((status)::text = ANY ((ARRAY['creating'::character varying, 'pending'::character varying, 'in_progress'::character varying, 'complete'::character varying, 'fail'::character varying, 'expired'::character varying, 'error'::character varying])::text[])))$indigo_expected_5ae1a68f55eba87d$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_age_verification_attempts.cms_age_verification_status';
  END IF;
  
END;$indigo_bootstrap_57a22fd4deeeffa4$;

--> statement-breakpoint
DO $indigo_bootstrap_bcd4fd0753e744e6$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_constraintdef(con.oid,false) FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_site_members' AND con.conname='cms_site_member_site' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_881085a618a62951$ALTER TABLE public."cms_site_members" ADD CONSTRAINT "cms_site_member_site" CHECK (((site_id)::text ~ '^[a-z][a-z0-9-]{1,39}$'::text))$indigo_ddl_881085a618a62951$;
    SELECT pg_get_constraintdef(con.oid,false) FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_site_members' AND con.conname='cms_site_member_site' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_b230976afaa93cbd$CHECK (((site_id)::text ~ '^[a-z][a-z0-9-]{1,39}$'::text))$indigo_expected_b230976afaa93cbd$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_site_members.cms_site_member_site';
  END IF;
  
END;$indigo_bootstrap_bcd4fd0753e744e6$;

--> statement-breakpoint
DO $indigo_bootstrap_09212cf8f2a9e80d$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_constraintdef(con.oid,false) FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_user_age_levels' AND con.conname='cms_user_age_level_range' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_0ece7f5fcf543cda$ALTER TABLE public."cms_user_age_levels" ADD CONSTRAINT "cms_user_age_level_range" CHECK (((level >= 1) AND (level <= 100)))$indigo_ddl_0ece7f5fcf543cda$;
    SELECT pg_get_constraintdef(con.oid,false) FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_user_age_levels' AND con.conname='cms_user_age_level_range' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_0e1bd38b2e891535$CHECK (((level >= 1) AND (level <= 100)))$indigo_expected_0e1bd38b2e891535$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_user_age_levels.cms_user_age_level_range';
  END IF;
  
END;$indigo_bootstrap_09212cf8f2a9e80d$;

--> statement-breakpoint
DO $indigo_bootstrap_ce53675ef95bc595$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='account_user_id_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_a7e93a9dc88b2f12$CREATE INDEX account_user_id_idx ON public.account USING btree (user_id)$indigo_ddl_a7e93a9dc88b2f12$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='account_user_id_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_a7e93a9dc88b2f12$CREATE INDEX account_user_id_idx ON public.account USING btree (user_id)$indigo_expected_a7e93a9dc88b2f12$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: account_user_id_idx';
  END IF;
  
END;$indigo_bootstrap_ce53675ef95bc595$;

--> statement-breakpoint
DO $indigo_bootstrap_3824b01d6c61a9a2$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_age_verification_session' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_753ef4d029f441d5$CREATE UNIQUE INDEX cms_age_verification_session ON public.cms_age_verification_attempts USING btree (provider, session_id)$indigo_ddl_753ef4d029f441d5$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_age_verification_session' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_753ef4d029f441d5$CREATE UNIQUE INDEX cms_age_verification_session ON public.cms_age_verification_attempts USING btree (provider, session_id)$indigo_expected_753ef4d029f441d5$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_age_verification_session';
  END IF;
  
END;$indigo_bootstrap_3824b01d6c61a9a2$;

--> statement-breakpoint
DO $indigo_bootstrap_88b1cb319377853b$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_age_verification_user' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_44ca7a9f26d2abc9$CREATE INDEX cms_age_verification_user ON public.cms_age_verification_attempts USING btree (user_id, created_at)$indigo_ddl_44ca7a9f26d2abc9$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_age_verification_user' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_44ca7a9f26d2abc9$CREATE INDEX cms_age_verification_user ON public.cms_age_verification_attempts USING btree (user_id, created_at)$indigo_expected_44ca7a9f26d2abc9$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_age_verification_user';
  END IF;
  
END;$indigo_bootstrap_88b1cb319377853b$;

--> statement-breakpoint
DO $indigo_bootstrap_dd1683e4a57b506c$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_audit_log_action_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_18cc8ac6797ffa49$CREATE INDEX cms_audit_log_action_idx ON public.cms_audit_log USING btree (action)$indigo_ddl_18cc8ac6797ffa49$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_audit_log_action_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_18cc8ac6797ffa49$CREATE INDEX cms_audit_log_action_idx ON public.cms_audit_log USING btree (action)$indigo_expected_18cc8ac6797ffa49$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_audit_log_action_idx';
  END IF;
  
END;$indigo_bootstrap_dd1683e4a57b506c$;

--> statement-breakpoint
DO $indigo_bootstrap_28feda4943e908a4$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_audit_log_created_at_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_2f685c2e3d4ad343$CREATE INDEX cms_audit_log_created_at_idx ON public.cms_audit_log USING btree (created_at)$indigo_ddl_2f685c2e3d4ad343$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_audit_log_created_at_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_2f685c2e3d4ad343$CREATE INDEX cms_audit_log_created_at_idx ON public.cms_audit_log USING btree (created_at)$indigo_expected_2f685c2e3d4ad343$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_audit_log_created_at_idx';
  END IF;
  
END;$indigo_bootstrap_28feda4943e908a4$;

--> statement-breakpoint
DO $indigo_bootstrap_416b4d39b8881e87$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_audit_log_entity_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_70e7714521bb91c3$CREATE INDEX cms_audit_log_entity_idx ON public.cms_audit_log USING btree (entity_type, entity_id)$indigo_ddl_70e7714521bb91c3$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_audit_log_entity_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_70e7714521bb91c3$CREATE INDEX cms_audit_log_entity_idx ON public.cms_audit_log USING btree (entity_type, entity_id)$indigo_expected_70e7714521bb91c3$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_audit_log_entity_idx';
  END IF;
  
END;$indigo_bootstrap_416b4d39b8881e87$;

--> statement-breakpoint
DO $indigo_bootstrap_a31f5be737ebc1d8$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_audit_log_user_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_36cc6db0517ce5d0$CREATE INDEX cms_audit_log_user_idx ON public.cms_audit_log USING btree (user_id)$indigo_ddl_36cc6db0517ce5d0$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_audit_log_user_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_36cc6db0517ce5d0$CREATE INDEX cms_audit_log_user_idx ON public.cms_audit_log USING btree (user_id)$indigo_expected_36cc6db0517ce5d0$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_audit_log_user_idx';
  END IF;
  
END;$indigo_bootstrap_a31f5be737ebc1d8$;

--> statement-breakpoint
DO $indigo_bootstrap_3ff6c54f428c78d1$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_categories_deleted_at_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_8874fcded9f948f3$CREATE INDEX cms_categories_deleted_at_idx ON public.cms_categories USING btree (deleted_at)$indigo_ddl_8874fcded9f948f3$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_categories_deleted_at_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_8874fcded9f948f3$CREATE INDEX cms_categories_deleted_at_idx ON public.cms_categories USING btree (deleted_at)$indigo_expected_8874fcded9f948f3$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_categories_deleted_at_idx';
  END IF;
  
END;$indigo_bootstrap_3ff6c54f428c78d1$;

--> statement-breakpoint
DO $indigo_bootstrap_eb00487e5a763e62$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_categories_group_lang_uniq' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_a23002472f6c42f2$CREATE UNIQUE INDEX cms_categories_group_lang_uniq ON public.cms_categories USING btree (translation_group, lang) WHERE (deleted_at IS NULL)$indigo_ddl_a23002472f6c42f2$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_categories_group_lang_uniq' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_a23002472f6c42f2$CREATE UNIQUE INDEX cms_categories_group_lang_uniq ON public.cms_categories USING btree (translation_group, lang) WHERE (deleted_at IS NULL)$indigo_expected_a23002472f6c42f2$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_categories_group_lang_uniq';
  END IF;
  
END;$indigo_bootstrap_eb00487e5a763e62$;

--> statement-breakpoint
DO $indigo_bootstrap_3739c2e234369870$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_categories_published_at_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_dd36a57bd55d3f3c$CREATE INDEX cms_categories_published_at_idx ON public.cms_categories USING btree (published_at)$indigo_ddl_dd36a57bd55d3f3c$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_categories_published_at_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_dd36a57bd55d3f3c$CREATE INDEX cms_categories_published_at_idx ON public.cms_categories USING btree (published_at)$indigo_expected_dd36a57bd55d3f3c$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_categories_published_at_idx';
  END IF;
  
END;$indigo_bootstrap_3739c2e234369870$;

--> statement-breakpoint
DO $indigo_bootstrap_32854720fa30d6da$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_categories_slug_lang_uniq' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_2cd20dfebf7c03e8$CREATE UNIQUE INDEX cms_categories_slug_lang_uniq ON public.cms_categories USING btree (slug, lang) WHERE (deleted_at IS NULL)$indigo_ddl_2cd20dfebf7c03e8$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_categories_slug_lang_uniq' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_2cd20dfebf7c03e8$CREATE UNIQUE INDEX cms_categories_slug_lang_uniq ON public.cms_categories USING btree (slug, lang) WHERE (deleted_at IS NULL)$indigo_expected_2cd20dfebf7c03e8$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_categories_slug_lang_uniq';
  END IF;
  
END;$indigo_bootstrap_32854720fa30d6da$;

--> statement-breakpoint
DO $indigo_bootstrap_703da016d1bdc9ba$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_categories_status_order_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_378aab4a9d815f5c$CREATE INDEX cms_categories_status_order_idx ON public.cms_categories USING btree (status, "order")$indigo_ddl_378aab4a9d815f5c$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_categories_status_order_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_378aab4a9d815f5c$CREATE INDEX cms_categories_status_order_idx ON public.cms_categories USING btree (status, "order")$indigo_expected_378aab4a9d815f5c$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_categories_status_order_idx';
  END IF;
  
END;$indigo_bootstrap_703da016d1bdc9ba$;

--> statement-breakpoint
DO $indigo_bootstrap_93fa95ecfe282725$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_categories_translation_group_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_8bb12ed1538bf6f4$CREATE INDEX cms_categories_translation_group_idx ON public.cms_categories USING btree (translation_group)$indigo_ddl_8bb12ed1538bf6f4$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_categories_translation_group_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_8bb12ed1538bf6f4$CREATE INDEX cms_categories_translation_group_idx ON public.cms_categories USING btree (translation_group)$indigo_expected_8bb12ed1538bf6f4$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_categories_translation_group_idx';
  END IF;
  
END;$indigo_bootstrap_93fa95ecfe282725$;

--> statement-breakpoint
DO $indigo_bootstrap_11b02af3f3f5952b$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_content_revisions_type_id_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_8ec9f1f7ae2b927e$CREATE INDEX cms_content_revisions_type_id_idx ON public.cms_content_revisions USING btree (content_type, content_id)$indigo_ddl_8ec9f1f7ae2b927e$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_content_revisions_type_id_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_8ec9f1f7ae2b927e$CREATE INDEX cms_content_revisions_type_id_idx ON public.cms_content_revisions USING btree (content_type, content_id)$indigo_expected_8ec9f1f7ae2b927e$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_content_revisions_type_id_idx';
  END IF;
  
END;$indigo_bootstrap_11b02af3f3f5952b$;

--> statement-breakpoint
DO $indigo_bootstrap_b69fd138d5fc360d$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_cfv_content_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_16998800fd81528b$CREATE INDEX cms_cfv_content_idx ON public.cms_custom_field_values USING btree (content_type, content_id)$indigo_ddl_16998800fd81528b$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_cfv_content_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_16998800fd81528b$CREATE INDEX cms_cfv_content_idx ON public.cms_custom_field_values USING btree (content_type, content_id)$indigo_expected_16998800fd81528b$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_cfv_content_idx';
  END IF;
  
END;$indigo_bootstrap_b69fd138d5fc360d$;

--> statement-breakpoint
DO $indigo_bootstrap_a1119ccd595abb42$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_cfv_definition_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_675476fb89ba5304$CREATE INDEX cms_cfv_definition_idx ON public.cms_custom_field_values USING btree (field_definition_id)$indigo_ddl_675476fb89ba5304$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_cfv_definition_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_675476fb89ba5304$CREATE INDEX cms_cfv_definition_idx ON public.cms_custom_field_values USING btree (field_definition_id)$indigo_expected_675476fb89ba5304$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_cfv_definition_idx';
  END IF;
  
END;$indigo_bootstrap_a1119ccd595abb42$;

--> statement-breakpoint
DO $indigo_bootstrap_e543fa151be130ff$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_cfv_unique_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_deda66d22c6551b8$CREATE UNIQUE INDEX cms_cfv_unique_idx ON public.cms_custom_field_values USING btree (field_definition_id, content_type, content_id)$indigo_ddl_deda66d22c6551b8$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_cfv_unique_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_deda66d22c6551b8$CREATE UNIQUE INDEX cms_cfv_unique_idx ON public.cms_custom_field_values USING btree (field_definition_id, content_type, content_id)$indigo_expected_deda66d22c6551b8$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_cfv_unique_idx';
  END IF;
  
END;$indigo_bootstrap_e543fa151be130ff$;

--> statement-breakpoint
DO $indigo_bootstrap_b2f9e8d52aeaf107$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_form_submissions_form_created_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_afda94d5e2762978$CREATE INDEX cms_form_submissions_form_created_idx ON public.cms_form_submissions USING btree (form_id, created_at)$indigo_ddl_afda94d5e2762978$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_form_submissions_form_created_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_afda94d5e2762978$CREATE INDEX cms_form_submissions_form_created_idx ON public.cms_form_submissions USING btree (form_id, created_at)$indigo_expected_afda94d5e2762978$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_form_submissions_form_created_idx';
  END IF;
  
END;$indigo_bootstrap_b2f9e8d52aeaf107$;

--> statement-breakpoint
DO $indigo_bootstrap_e879765f35c0c40d$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_media_created_at_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_49e4b2ac828eca59$CREATE INDEX cms_media_created_at_idx ON public.cms_media USING btree (created_at)$indigo_ddl_49e4b2ac828eca59$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_media_created_at_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_49e4b2ac828eca59$CREATE INDEX cms_media_created_at_idx ON public.cms_media USING btree (created_at)$indigo_expected_49e4b2ac828eca59$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_media_created_at_idx';
  END IF;
  
END;$indigo_bootstrap_e879765f35c0c40d$;

--> statement-breakpoint
DO $indigo_bootstrap_0d8c4471fe789542$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_media_deleted_at_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_84f38a642bd12c6a$CREATE INDEX cms_media_deleted_at_idx ON public.cms_media USING btree (deleted_at)$indigo_ddl_84f38a642bd12c6a$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_media_deleted_at_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_84f38a642bd12c6a$CREATE INDEX cms_media_deleted_at_idx ON public.cms_media USING btree (deleted_at)$indigo_expected_84f38a642bd12c6a$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_media_deleted_at_idx';
  END IF;
  
END;$indigo_bootstrap_0d8c4471fe789542$;

--> statement-breakpoint
DO $indigo_bootstrap_76c1325feca28e8b$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_media_file_type_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_f15b7c4b279d9ba2$CREATE INDEX cms_media_file_type_idx ON public.cms_media USING btree (file_type)$indigo_ddl_f15b7c4b279d9ba2$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_media_file_type_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_f15b7c4b279d9ba2$CREATE INDEX cms_media_file_type_idx ON public.cms_media USING btree (file_type)$indigo_expected_f15b7c4b279d9ba2$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_media_file_type_idx';
  END IF;
  
END;$indigo_bootstrap_76c1325feca28e8b$;

--> statement-breakpoint
DO $indigo_bootstrap_26b54787a24727fa$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_media_uploaded_by_id_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_2e5489620570873a$CREATE INDEX cms_media_uploaded_by_id_idx ON public.cms_media USING btree (uploaded_by_id)$indigo_ddl_2e5489620570873a$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_media_uploaded_by_id_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_2e5489620570873a$CREATE INDEX cms_media_uploaded_by_id_idx ON public.cms_media USING btree (uploaded_by_id)$indigo_expected_2e5489620570873a$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_media_uploaded_by_id_idx';
  END IF;
  
END;$indigo_bootstrap_26b54787a24727fa$;

--> statement-breakpoint
DO $indigo_bootstrap_2c6ddf5794f55fe4$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_menu_items_menu_id_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_c97557f7c79003ac$CREATE INDEX cms_menu_items_menu_id_idx ON public.cms_menu_items USING btree (menu_id)$indigo_ddl_c97557f7c79003ac$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_menu_items_menu_id_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_c97557f7c79003ac$CREATE INDEX cms_menu_items_menu_id_idx ON public.cms_menu_items USING btree (menu_id)$indigo_expected_c97557f7c79003ac$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_menu_items_menu_id_idx';
  END IF;
  
END;$indigo_bootstrap_2c6ddf5794f55fe4$;

--> statement-breakpoint
DO $indigo_bootstrap_35223cb5e120fe1e$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_menu_items_parent_order_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_a26976a56d5355e9$CREATE INDEX cms_menu_items_parent_order_idx ON public.cms_menu_items USING btree (menu_id, parent_id, "order")$indigo_ddl_a26976a56d5355e9$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_menu_items_parent_order_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_a26976a56d5355e9$CREATE INDEX cms_menu_items_parent_order_idx ON public.cms_menu_items USING btree (menu_id, parent_id, "order")$indigo_expected_a26976a56d5355e9$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_menu_items_parent_order_idx';
  END IF;
  
END;$indigo_bootstrap_35223cb5e120fe1e$;

--> statement-breakpoint
DO $indigo_bootstrap_adbbd7456dbbfe06$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_menus_slug_uniq' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_06d480df1eed2fc7$CREATE UNIQUE INDEX cms_menus_slug_uniq ON public.cms_menus USING btree (slug)$indigo_ddl_06d480df1eed2fc7$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_menus_slug_uniq' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_06d480df1eed2fc7$CREATE UNIQUE INDEX cms_menus_slug_uniq ON public.cms_menus USING btree (slug)$indigo_expected_06d480df1eed2fc7$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_menus_slug_uniq';
  END IF;
  
END;$indigo_bootstrap_adbbd7456dbbfe06$;

--> statement-breakpoint
DO $indigo_bootstrap_3848da9baa02ca27$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_portfolio_deleted_at_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_35f143df11f90e44$CREATE INDEX cms_portfolio_deleted_at_idx ON public.cms_portfolio USING btree (deleted_at)$indigo_ddl_35f143df11f90e44$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_portfolio_deleted_at_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_35f143df11f90e44$CREATE INDEX cms_portfolio_deleted_at_idx ON public.cms_portfolio USING btree (deleted_at)$indigo_expected_35f143df11f90e44$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_portfolio_deleted_at_idx';
  END IF;
  
END;$indigo_bootstrap_3848da9baa02ca27$;

--> statement-breakpoint
DO $indigo_bootstrap_7d36d68096621b6d$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_portfolio_group_lang_uniq' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_d1961f8cda38a660$CREATE UNIQUE INDEX cms_portfolio_group_lang_uniq ON public.cms_portfolio USING btree (translation_group, lang) WHERE (deleted_at IS NULL)$indigo_ddl_d1961f8cda38a660$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_portfolio_group_lang_uniq' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_d1961f8cda38a660$CREATE UNIQUE INDEX cms_portfolio_group_lang_uniq ON public.cms_portfolio USING btree (translation_group, lang) WHERE (deleted_at IS NULL)$indigo_expected_d1961f8cda38a660$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_portfolio_group_lang_uniq';
  END IF;
  
END;$indigo_bootstrap_7d36d68096621b6d$;

--> statement-breakpoint
DO $indigo_bootstrap_bb6ec3818de0c085$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_portfolio_published_at_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_2cb3141ed6002708$CREATE INDEX cms_portfolio_published_at_idx ON public.cms_portfolio USING btree (published_at)$indigo_ddl_2cb3141ed6002708$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_portfolio_published_at_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_2cb3141ed6002708$CREATE INDEX cms_portfolio_published_at_idx ON public.cms_portfolio USING btree (published_at)$indigo_expected_2cb3141ed6002708$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_portfolio_published_at_idx';
  END IF;
  
END;$indigo_bootstrap_bb6ec3818de0c085$;

--> statement-breakpoint
DO $indigo_bootstrap_69bac8ea996aeae2$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_portfolio_slug_lang_uniq' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_cae0003d3bdaef70$CREATE UNIQUE INDEX cms_portfolio_slug_lang_uniq ON public.cms_portfolio USING btree (slug, lang) WHERE (deleted_at IS NULL)$indigo_ddl_cae0003d3bdaef70$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_portfolio_slug_lang_uniq' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_cae0003d3bdaef70$CREATE UNIQUE INDEX cms_portfolio_slug_lang_uniq ON public.cms_portfolio USING btree (slug, lang) WHERE (deleted_at IS NULL)$indigo_expected_cae0003d3bdaef70$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_portfolio_slug_lang_uniq';
  END IF;
  
END;$indigo_bootstrap_69bac8ea996aeae2$;

--> statement-breakpoint
DO $indigo_bootstrap_f667fd71a29bfcba$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_portfolio_status_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_511678a7e5d952f5$CREATE INDEX cms_portfolio_status_idx ON public.cms_portfolio USING btree (status)$indigo_ddl_511678a7e5d952f5$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_portfolio_status_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_511678a7e5d952f5$CREATE INDEX cms_portfolio_status_idx ON public.cms_portfolio USING btree (status)$indigo_expected_511678a7e5d952f5$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_portfolio_status_idx';
  END IF;
  
END;$indigo_bootstrap_f667fd71a29bfcba$;

--> statement-breakpoint
DO $indigo_bootstrap_012f7ff18bc64ce2$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_portfolio_translation_group_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_133e1196f676ba37$CREATE INDEX cms_portfolio_translation_group_idx ON public.cms_portfolio USING btree (translation_group)$indigo_ddl_133e1196f676ba37$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_portfolio_translation_group_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_133e1196f676ba37$CREATE INDEX cms_portfolio_translation_group_idx ON public.cms_portfolio USING btree (translation_group)$indigo_expected_133e1196f676ba37$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_portfolio_translation_group_idx';
  END IF;
  
END;$indigo_bootstrap_012f7ff18bc64ce2$;

--> statement-breakpoint
DO $indigo_bootstrap_246c84dc30561497$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_post_attachments_deleted_at_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_fffe6ef8cbb4776a$CREATE INDEX cms_post_attachments_deleted_at_idx ON public.cms_post_attachments USING btree (deleted_at)$indigo_ddl_fffe6ef8cbb4776a$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_post_attachments_deleted_at_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_fffe6ef8cbb4776a$CREATE INDEX cms_post_attachments_deleted_at_idx ON public.cms_post_attachments USING btree (deleted_at)$indigo_expected_fffe6ef8cbb4776a$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_post_attachments_deleted_at_idx';
  END IF;
  
END;$indigo_bootstrap_246c84dc30561497$;

--> statement-breakpoint
DO $indigo_bootstrap_74e6c62711b63a9d$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_post_attachments_file_type_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_2da8f5d9173820fc$CREATE INDEX cms_post_attachments_file_type_idx ON public.cms_post_attachments USING btree (file_type)$indigo_ddl_2da8f5d9173820fc$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_post_attachments_file_type_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_2da8f5d9173820fc$CREATE INDEX cms_post_attachments_file_type_idx ON public.cms_post_attachments USING btree (file_type)$indigo_expected_2da8f5d9173820fc$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_post_attachments_file_type_idx';
  END IF;
  
END;$indigo_bootstrap_74e6c62711b63a9d$;

--> statement-breakpoint
DO $indigo_bootstrap_2c0d778c5d67e8bf$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_post_attachments_post_id_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_44d7efe11e893fb6$CREATE INDEX cms_post_attachments_post_id_idx ON public.cms_post_attachments USING btree (post_id)$indigo_ddl_44d7efe11e893fb6$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_post_attachments_post_id_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_44d7efe11e893fb6$CREATE INDEX cms_post_attachments_post_id_idx ON public.cms_post_attachments USING btree (post_id)$indigo_expected_44d7efe11e893fb6$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_post_attachments_post_id_idx';
  END IF;
  
END;$indigo_bootstrap_2c0d778c5d67e8bf$;

--> statement-breakpoint
DO $indigo_bootstrap_94894ccf8d3c6cc5$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_post_attachments_source_path_active_uniq' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_2337b96acfae5e46$CREATE UNIQUE INDEX cms_post_attachments_source_path_active_uniq ON public.cms_post_attachments USING btree (source_path) WHERE (deleted_at IS NULL)$indigo_ddl_2337b96acfae5e46$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_post_attachments_source_path_active_uniq' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_2337b96acfae5e46$CREATE UNIQUE INDEX cms_post_attachments_source_path_active_uniq ON public.cms_post_attachments USING btree (source_path) WHERE (deleted_at IS NULL)$indigo_expected_2337b96acfae5e46$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_post_attachments_source_path_active_uniq';
  END IF;
  
END;$indigo_bootstrap_94894ccf8d3c6cc5$;

--> statement-breakpoint
DO $indigo_bootstrap_4c2fd158161e6c0a$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_author_id_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_e57687620b2c6190$CREATE INDEX cms_posts_author_id_idx ON public.cms_posts USING btree (author_id)$indigo_ddl_e57687620b2c6190$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_author_id_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_e57687620b2c6190$CREATE INDEX cms_posts_author_id_idx ON public.cms_posts USING btree (author_id)$indigo_expected_e57687620b2c6190$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_posts_author_id_idx';
  END IF;
  
END;$indigo_bootstrap_4c2fd158161e6c0a$;

--> statement-breakpoint
DO $indigo_bootstrap_762c7591423a9aa2$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_created_at_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_94a3c057fb222564$CREATE INDEX cms_posts_created_at_idx ON public.cms_posts USING btree (created_at)$indigo_ddl_94a3c057fb222564$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_created_at_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_94a3c057fb222564$CREATE INDEX cms_posts_created_at_idx ON public.cms_posts USING btree (created_at)$indigo_expected_94a3c057fb222564$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_posts_created_at_idx';
  END IF;
  
END;$indigo_bootstrap_762c7591423a9aa2$;

--> statement-breakpoint
DO $indigo_bootstrap_a144352fea6658fb$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_deleted_at_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_1cf7d4bfeabfbab0$CREATE INDEX cms_posts_deleted_at_idx ON public.cms_posts USING btree (deleted_at)$indigo_ddl_1cf7d4bfeabfbab0$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_deleted_at_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_1cf7d4bfeabfbab0$CREATE INDEX cms_posts_deleted_at_idx ON public.cms_posts USING btree (deleted_at)$indigo_expected_1cf7d4bfeabfbab0$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_posts_deleted_at_idx';
  END IF;
  
END;$indigo_bootstrap_a144352fea6658fb$;

--> statement-breakpoint
DO $indigo_bootstrap_1b41ca3061dcbed5$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_group_lang_uniq' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_3cdecd5424c78a24$CREATE UNIQUE INDEX cms_posts_group_lang_uniq ON public.cms_posts USING btree (translation_group, lang) WHERE (deleted_at IS NULL)$indigo_ddl_3cdecd5424c78a24$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_group_lang_uniq' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_3cdecd5424c78a24$CREATE UNIQUE INDEX cms_posts_group_lang_uniq ON public.cms_posts USING btree (translation_group, lang) WHERE (deleted_at IS NULL)$indigo_expected_3cdecd5424c78a24$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_posts_group_lang_uniq';
  END IF;
  
END;$indigo_bootstrap_1b41ca3061dcbed5$;

--> statement-breakpoint
DO $indigo_bootstrap_d27992bc5e14e06c$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_parent_id_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_8800ed9feb02a679$CREATE INDEX cms_posts_parent_id_idx ON public.cms_posts USING btree (parent_id)$indigo_ddl_8800ed9feb02a679$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_parent_id_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_8800ed9feb02a679$CREATE INDEX cms_posts_parent_id_idx ON public.cms_posts USING btree (parent_id)$indigo_expected_8800ed9feb02a679$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_posts_parent_id_idx';
  END IF;
  
END;$indigo_bootstrap_d27992bc5e14e06c$;

--> statement-breakpoint
DO $indigo_bootstrap_eb783a959ebc528e$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_published_at_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_2b531c3dc50cc77d$CREATE INDEX cms_posts_published_at_idx ON public.cms_posts USING btree (published_at)$indigo_ddl_2b531c3dc50cc77d$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_published_at_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_2b531c3dc50cc77d$CREATE INDEX cms_posts_published_at_idx ON public.cms_posts USING btree (published_at)$indigo_expected_2b531c3dc50cc77d$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_posts_published_at_idx';
  END IF;
  
END;$indigo_bootstrap_eb783a959ebc528e$;

--> statement-breakpoint
DO $indigo_bootstrap_45d99c2259f82667$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_search_vector_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_89e3f297e966e676$CREATE INDEX cms_posts_search_vector_idx ON public.cms_posts USING gin (search_vector)$indigo_ddl_89e3f297e966e676$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_search_vector_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_89e3f297e966e676$CREATE INDEX cms_posts_search_vector_idx ON public.cms_posts USING gin (search_vector)$indigo_expected_89e3f297e966e676$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_posts_search_vector_idx';
  END IF;
  
END;$indigo_bootstrap_45d99c2259f82667$;

--> statement-breakpoint
DO $indigo_bootstrap_14c42e9fa4823735$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_slug_lang_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_d10c7d61b6dc4475$CREATE INDEX cms_posts_slug_lang_idx ON public.cms_posts USING btree (slug, lang)$indigo_ddl_d10c7d61b6dc4475$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_slug_lang_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_d10c7d61b6dc4475$CREATE INDEX cms_posts_slug_lang_idx ON public.cms_posts USING btree (slug, lang)$indigo_expected_d10c7d61b6dc4475$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_posts_slug_lang_idx';
  END IF;
  
END;$indigo_bootstrap_14c42e9fa4823735$;

--> statement-breakpoint
DO $indigo_bootstrap_b1f6b6ecf63f86b7$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_status_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_79c06e95636f81bf$CREATE INDEX cms_posts_status_idx ON public.cms_posts USING btree (status)$indigo_ddl_79c06e95636f81bf$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_status_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_79c06e95636f81bf$CREATE INDEX cms_posts_status_idx ON public.cms_posts USING btree (status)$indigo_expected_79c06e95636f81bf$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_posts_status_idx';
  END IF;
  
END;$indigo_bootstrap_b1f6b6ecf63f86b7$;

--> statement-breakpoint
DO $indigo_bootstrap_ada0cea8881ac67e$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_translation_group_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_5fbb40dc3b2af7ac$CREATE INDEX cms_posts_translation_group_idx ON public.cms_posts USING btree (translation_group)$indigo_ddl_5fbb40dc3b2af7ac$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_translation_group_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_5fbb40dc3b2af7ac$CREATE INDEX cms_posts_translation_group_idx ON public.cms_posts USING btree (translation_group)$indigo_expected_5fbb40dc3b2af7ac$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_posts_translation_group_idx';
  END IF;
  
END;$indigo_bootstrap_ada0cea8881ac67e$;

--> statement-breakpoint
DO $indigo_bootstrap_f0089fb5ddeada9e$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_type_lang_slug_uniq' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_15cc3e2b9f716449$CREATE UNIQUE INDEX cms_posts_type_lang_slug_uniq ON public.cms_posts USING btree (type, lang, slug) WHERE (deleted_at IS NULL)$indigo_ddl_15cc3e2b9f716449$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_type_lang_slug_uniq' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_15cc3e2b9f716449$CREATE UNIQUE INDEX cms_posts_type_lang_slug_uniq ON public.cms_posts USING btree (type, lang, slug) WHERE (deleted_at IS NULL)$indigo_expected_15cc3e2b9f716449$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_posts_type_lang_slug_uniq';
  END IF;
  
END;$indigo_bootstrap_f0089fb5ddeada9e$;

--> statement-breakpoint
DO $indigo_bootstrap_7371edec02f77f74$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_type_status_lang_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_3a1d929f437e565c$CREATE INDEX cms_posts_type_status_lang_idx ON public.cms_posts USING btree (type, status, lang)$indigo_ddl_3a1d929f437e565c$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_posts_type_status_lang_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_3a1d929f437e565c$CREATE INDEX cms_posts_type_status_lang_idx ON public.cms_posts USING btree (type, status, lang)$indigo_expected_3a1d929f437e565c$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_posts_type_status_lang_idx';
  END IF;
  
END;$indigo_bootstrap_7371edec02f77f74$;

--> statement-breakpoint
DO $indigo_bootstrap_ae8cc7e57c644743$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='private_blob_claim_key_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_659d3417dc241dfd$CREATE INDEX private_blob_claim_key_idx ON public.cms_private_blob_claims USING btree (key)$indigo_ddl_659d3417dc241dfd$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='private_blob_claim_key_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_659d3417dc241dfd$CREATE INDEX private_blob_claim_key_idx ON public.cms_private_blob_claims USING btree (key)$indigo_expected_659d3417dc241dfd$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: private_blob_claim_key_idx';
  END IF;
  
END;$indigo_bootstrap_ae8cc7e57c644743$;

--> statement-breakpoint
DO $indigo_bootstrap_57eebb6751370b1b$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_reactions_content_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_979ef034c06a3274$CREATE INDEX cms_reactions_content_idx ON public.cms_reactions USING btree (content_type, content_id)$indigo_ddl_979ef034c06a3274$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_reactions_content_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_979ef034c06a3274$CREATE INDEX cms_reactions_content_idx ON public.cms_reactions USING btree (content_type, content_id)$indigo_expected_979ef034c06a3274$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_reactions_content_idx';
  END IF;
  
END;$indigo_bootstrap_57eebb6751370b1b$;

--> statement-breakpoint
DO $indigo_bootstrap_21587ab806851460$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_reactions_user_content_uniq' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_86b71c33b82f661b$CREATE UNIQUE INDEX cms_reactions_user_content_uniq ON public.cms_reactions USING btree (user_id, content_type, content_id)$indigo_ddl_86b71c33b82f661b$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_reactions_user_content_uniq' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_86b71c33b82f661b$CREATE UNIQUE INDEX cms_reactions_user_content_uniq ON public.cms_reactions USING btree (user_id, content_type, content_id)$indigo_expected_86b71c33b82f661b$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_reactions_user_content_uniq';
  END IF;
  
END;$indigo_bootstrap_21587ab806851460$;

--> statement-breakpoint
DO $indigo_bootstrap_55dc5ea6aea5dbd3$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_showcase_deleted_at_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_7225712d8ffed0a8$CREATE INDEX cms_showcase_deleted_at_idx ON public.cms_showcase USING btree (deleted_at)$indigo_ddl_7225712d8ffed0a8$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_showcase_deleted_at_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_7225712d8ffed0a8$CREATE INDEX cms_showcase_deleted_at_idx ON public.cms_showcase USING btree (deleted_at)$indigo_expected_7225712d8ffed0a8$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_showcase_deleted_at_idx';
  END IF;
  
END;$indigo_bootstrap_55dc5ea6aea5dbd3$;

--> statement-breakpoint
DO $indigo_bootstrap_ae871c9837881510$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_showcase_group_lang_uniq' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_9421fc8c0acb9be2$CREATE UNIQUE INDEX cms_showcase_group_lang_uniq ON public.cms_showcase USING btree (translation_group, lang) WHERE (deleted_at IS NULL)$indigo_ddl_9421fc8c0acb9be2$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_showcase_group_lang_uniq' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_9421fc8c0acb9be2$CREATE UNIQUE INDEX cms_showcase_group_lang_uniq ON public.cms_showcase USING btree (translation_group, lang) WHERE (deleted_at IS NULL)$indigo_expected_9421fc8c0acb9be2$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_showcase_group_lang_uniq';
  END IF;
  
END;$indigo_bootstrap_ae871c9837881510$;

--> statement-breakpoint
DO $indigo_bootstrap_69b65d9e8d661f06$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_showcase_slug_lang_uniq' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_11a8ca8b71d3b008$CREATE UNIQUE INDEX cms_showcase_slug_lang_uniq ON public.cms_showcase USING btree (slug, lang) WHERE (deleted_at IS NULL)$indigo_ddl_11a8ca8b71d3b008$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_showcase_slug_lang_uniq' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_11a8ca8b71d3b008$CREATE UNIQUE INDEX cms_showcase_slug_lang_uniq ON public.cms_showcase USING btree (slug, lang) WHERE (deleted_at IS NULL)$indigo_expected_11a8ca8b71d3b008$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_showcase_slug_lang_uniq';
  END IF;
  
END;$indigo_bootstrap_69b65d9e8d661f06$;

--> statement-breakpoint
DO $indigo_bootstrap_7c7ca844fdfdd72c$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_showcase_sort_order_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_6518e92b92f63b21$CREATE INDEX cms_showcase_sort_order_idx ON public.cms_showcase USING btree (sort_order)$indigo_ddl_6518e92b92f63b21$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_showcase_sort_order_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_6518e92b92f63b21$CREATE INDEX cms_showcase_sort_order_idx ON public.cms_showcase USING btree (sort_order)$indigo_expected_6518e92b92f63b21$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_showcase_sort_order_idx';
  END IF;
  
END;$indigo_bootstrap_7c7ca844fdfdd72c$;

--> statement-breakpoint
DO $indigo_bootstrap_0323a6f0858a56d9$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_showcase_status_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_7dcaf4c1eff5f1c5$CREATE INDEX cms_showcase_status_idx ON public.cms_showcase USING btree (status)$indigo_ddl_7dcaf4c1eff5f1c5$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_showcase_status_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_7dcaf4c1eff5f1c5$CREATE INDEX cms_showcase_status_idx ON public.cms_showcase USING btree (status)$indigo_expected_7dcaf4c1eff5f1c5$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_showcase_status_idx';
  END IF;
  
END;$indigo_bootstrap_0323a6f0858a56d9$;

--> statement-breakpoint
DO $indigo_bootstrap_31dad83535dc1168$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_showcase_translation_group_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_c686f2bb12280640$CREATE INDEX cms_showcase_translation_group_idx ON public.cms_showcase USING btree (translation_group)$indigo_ddl_c686f2bb12280640$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_showcase_translation_group_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_c686f2bb12280640$CREATE INDEX cms_showcase_translation_group_idx ON public.cms_showcase USING btree (translation_group)$indigo_expected_c686f2bb12280640$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_showcase_translation_group_idx';
  END IF;
  
END;$indigo_bootstrap_31dad83535dc1168$;

--> statement-breakpoint
DO $indigo_bootstrap_a73a976b84083d9a$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_slug_redirects_lookup_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_1db463f31b3d27e7$CREATE INDEX cms_slug_redirects_lookup_idx ON public.cms_slug_redirects USING btree (old_slug, url_prefix)$indigo_ddl_1db463f31b3d27e7$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_slug_redirects_lookup_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_1db463f31b3d27e7$CREATE INDEX cms_slug_redirects_lookup_idx ON public.cms_slug_redirects USING btree (old_slug, url_prefix)$indigo_expected_1db463f31b3d27e7$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_slug_redirects_lookup_idx';
  END IF;
  
END;$indigo_bootstrap_a73a976b84083d9a$;

--> statement-breakpoint
DO $indigo_bootstrap_925a500e5e39b73d$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_term_rel_object_id_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_28d58bd1f0f2f217$CREATE INDEX cms_term_rel_object_id_idx ON public.cms_term_relationships USING btree (object_id)$indigo_ddl_28d58bd1f0f2f217$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_term_rel_object_id_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_28d58bd1f0f2f217$CREATE INDEX cms_term_rel_object_id_idx ON public.cms_term_relationships USING btree (object_id)$indigo_expected_28d58bd1f0f2f217$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_term_rel_object_id_idx';
  END IF;
  
END;$indigo_bootstrap_925a500e5e39b73d$;

--> statement-breakpoint
DO $indigo_bootstrap_575b77cce1e40244$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_term_rel_taxonomy_id_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_0bc60cae27170eb8$CREATE INDEX cms_term_rel_taxonomy_id_idx ON public.cms_term_relationships USING btree (taxonomy_id)$indigo_ddl_0bc60cae27170eb8$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_term_rel_taxonomy_id_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_0bc60cae27170eb8$CREATE INDEX cms_term_rel_taxonomy_id_idx ON public.cms_term_relationships USING btree (taxonomy_id)$indigo_expected_0bc60cae27170eb8$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_term_rel_taxonomy_id_idx';
  END IF;
  
END;$indigo_bootstrap_575b77cce1e40244$;

--> statement-breakpoint
DO $indigo_bootstrap_35eca8c65a1b7ddd$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_term_rel_term_id_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_51615a03939a7994$CREATE INDEX cms_term_rel_term_id_idx ON public.cms_term_relationships USING btree (term_id)$indigo_ddl_51615a03939a7994$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_term_rel_term_id_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_51615a03939a7994$CREATE INDEX cms_term_rel_term_id_idx ON public.cms_term_relationships USING btree (term_id)$indigo_expected_51615a03939a7994$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_term_rel_term_id_idx';
  END IF;
  
END;$indigo_bootstrap_35eca8c65a1b7ddd$;

--> statement-breakpoint
DO $indigo_bootstrap_da866d058e5d3f4a$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_terms_deleted_at_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_82488d1bdc62214c$CREATE INDEX cms_terms_deleted_at_idx ON public.cms_terms USING btree (deleted_at)$indigo_ddl_82488d1bdc62214c$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_terms_deleted_at_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_82488d1bdc62214c$CREATE INDEX cms_terms_deleted_at_idx ON public.cms_terms USING btree (deleted_at)$indigo_expected_82488d1bdc62214c$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_terms_deleted_at_idx';
  END IF;
  
END;$indigo_bootstrap_da866d058e5d3f4a$;

--> statement-breakpoint
DO $indigo_bootstrap_8f327046288ddc90$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_terms_status_order_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_6d8e4b0020930fdc$CREATE INDEX cms_terms_status_order_idx ON public.cms_terms USING btree (status, "order")$indigo_ddl_6d8e4b0020930fdc$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_terms_status_order_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_6d8e4b0020930fdc$CREATE INDEX cms_terms_status_order_idx ON public.cms_terms USING btree (status, "order")$indigo_expected_6d8e4b0020930fdc$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_terms_status_order_idx';
  END IF;
  
END;$indigo_bootstrap_8f327046288ddc90$;

--> statement-breakpoint
DO $indigo_bootstrap_2f571f79c4ab7279$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_terms_taxonomy_id_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_0285d4e23292e844$CREATE INDEX cms_terms_taxonomy_id_idx ON public.cms_terms USING btree (taxonomy_id)$indigo_ddl_0285d4e23292e844$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_terms_taxonomy_id_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_0285d4e23292e844$CREATE INDEX cms_terms_taxonomy_id_idx ON public.cms_terms USING btree (taxonomy_id)$indigo_expected_0285d4e23292e844$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_terms_taxonomy_id_idx';
  END IF;
  
END;$indigo_bootstrap_2f571f79c4ab7279$;

--> statement-breakpoint
DO $indigo_bootstrap_0994ba22dc1e1ea3$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_terms_taxonomy_slug_lang_uniq' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_e13d5f24e59b9ea8$CREATE UNIQUE INDEX cms_terms_taxonomy_slug_lang_uniq ON public.cms_terms USING btree (taxonomy_id, slug, lang) WHERE (deleted_at IS NULL)$indigo_ddl_e13d5f24e59b9ea8$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_terms_taxonomy_slug_lang_uniq' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_e13d5f24e59b9ea8$CREATE UNIQUE INDEX cms_terms_taxonomy_slug_lang_uniq ON public.cms_terms USING btree (taxonomy_id, slug, lang) WHERE (deleted_at IS NULL)$indigo_expected_e13d5f24e59b9ea8$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_terms_taxonomy_slug_lang_uniq';
  END IF;
  
END;$indigo_bootstrap_0994ba22dc1e1ea3$;

--> statement-breakpoint
DO $indigo_bootstrap_598b0935b2b0d4af$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_translations_created_at_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_a18fd3f27f116920$CREATE INDEX cms_translations_created_at_idx ON public.cms_translations USING btree (created_at)$indigo_ddl_a18fd3f27f116920$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_translations_created_at_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_a18fd3f27f116920$CREATE INDEX cms_translations_created_at_idx ON public.cms_translations USING btree (created_at)$indigo_expected_a18fd3f27f116920$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_translations_created_at_idx';
  END IF;
  
END;$indigo_bootstrap_598b0935b2b0d4af$;

--> statement-breakpoint
DO $indigo_bootstrap_d7026f8c9d7f6600$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_translations_lang_to_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_554170e49dee47fb$CREATE INDEX cms_translations_lang_to_idx ON public.cms_translations USING btree (lang_to)$indigo_ddl_554170e49dee47fb$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_translations_lang_to_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_554170e49dee47fb$CREATE INDEX cms_translations_lang_to_idx ON public.cms_translations USING btree (lang_to)$indigo_expected_554170e49dee47fb$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_translations_lang_to_idx';
  END IF;
  
END;$indigo_bootstrap_d7026f8c9d7f6600$;

--> statement-breakpoint
DO $indigo_bootstrap_9e96e38c5b9513e6$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_webhook_deliveries_status_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_c928be6e3858ea0f$CREATE INDEX cms_webhook_deliveries_status_idx ON public.cms_webhook_deliveries USING btree (status)$indigo_ddl_c928be6e3858ea0f$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_webhook_deliveries_status_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_c928be6e3858ea0f$CREATE INDEX cms_webhook_deliveries_status_idx ON public.cms_webhook_deliveries USING btree (status)$indigo_expected_c928be6e3858ea0f$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_webhook_deliveries_status_idx';
  END IF;
  
END;$indigo_bootstrap_9e96e38c5b9513e6$;

--> statement-breakpoint
DO $indigo_bootstrap_3728559472baab9d$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_webhook_deliveries_webhook_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_990913cf22e905e3$CREATE INDEX cms_webhook_deliveries_webhook_idx ON public.cms_webhook_deliveries USING btree (webhook_id, created_at)$indigo_ddl_990913cf22e905e3$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_webhook_deliveries_webhook_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_990913cf22e905e3$CREATE INDEX cms_webhook_deliveries_webhook_idx ON public.cms_webhook_deliveries USING btree (webhook_id, created_at)$indigo_expected_990913cf22e905e3$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_webhook_deliveries_webhook_idx';
  END IF;
  
END;$indigo_bootstrap_3728559472baab9d$;

--> statement-breakpoint
DO $indigo_bootstrap_ea139930c247e748$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_webhooks_active_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_d9e9c57f1403638a$CREATE INDEX cms_webhooks_active_idx ON public.cms_webhooks USING btree (active)$indigo_ddl_d9e9c57f1403638a$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='cms_webhooks_active_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_d9e9c57f1403638a$CREATE INDEX cms_webhooks_active_idx ON public.cms_webhooks USING btree (active)$indigo_expected_d9e9c57f1403638a$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: cms_webhooks_active_idx';
  END IF;
  
END;$indigo_bootstrap_ea139930c247e748$;

--> statement-breakpoint
DO $indigo_bootstrap_0e9d3d3fa69eda04$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='member_organization_id_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_da8d6af9d680f611$CREATE INDEX member_organization_id_idx ON public.member USING btree (organization_id)$indigo_ddl_da8d6af9d680f611$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='member_organization_id_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_da8d6af9d680f611$CREATE INDEX member_organization_id_idx ON public.member USING btree (organization_id)$indigo_expected_da8d6af9d680f611$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: member_organization_id_idx';
  END IF;
  
END;$indigo_bootstrap_0e9d3d3fa69eda04$;

--> statement-breakpoint
DO $indigo_bootstrap_c9a3b50f6f382642$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='member_user_id_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_99b3b8d318933cd6$CREATE INDEX member_user_id_idx ON public.member USING btree (user_id)$indigo_ddl_99b3b8d318933cd6$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='member_user_id_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_99b3b8d318933cd6$CREATE INDEX member_user_id_idx ON public.member USING btree (user_id)$indigo_expected_99b3b8d318933cd6$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: member_user_id_idx';
  END IF;
  
END;$indigo_bootstrap_c9a3b50f6f382642$;

--> statement-breakpoint
DO $indigo_bootstrap_9bf3d6eb78946924$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='saas_notifications_org_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_c80cf321caa0bf2c$CREATE INDEX saas_notifications_org_idx ON public.saas_notifications USING btree (org_id)$indigo_ddl_c80cf321caa0bf2c$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='saas_notifications_org_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_c80cf321caa0bf2c$CREATE INDEX saas_notifications_org_idx ON public.saas_notifications USING btree (org_id)$indigo_expected_c80cf321caa0bf2c$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: saas_notifications_org_idx';
  END IF;
  
END;$indigo_bootstrap_9bf3d6eb78946924$;

--> statement-breakpoint
DO $indigo_bootstrap_e20675a8b399bc1a$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='saas_notifications_user_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_8c5332eece5d80b5$CREATE INDEX saas_notifications_user_idx ON public.saas_notifications USING btree (user_id, read, created_at)$indigo_ddl_8c5332eece5d80b5$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='saas_notifications_user_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_8c5332eece5d80b5$CREATE INDEX saas_notifications_user_idx ON public.saas_notifications USING btree (user_id, read, created_at)$indigo_expected_8c5332eece5d80b5$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: saas_notifications_user_idx';
  END IF;
  
END;$indigo_bootstrap_e20675a8b399bc1a$;

--> statement-breakpoint
DO $indigo_bootstrap_c683177eb37c21c6$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='saas_projects_deleted_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_24b113d3781adfc8$CREATE INDEX saas_projects_deleted_idx ON public.saas_projects USING btree (deleted_at)$indigo_ddl_24b113d3781adfc8$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='saas_projects_deleted_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_24b113d3781adfc8$CREATE INDEX saas_projects_deleted_idx ON public.saas_projects USING btree (deleted_at)$indigo_expected_24b113d3781adfc8$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: saas_projects_deleted_idx';
  END IF;
  
END;$indigo_bootstrap_c683177eb37c21c6$;

--> statement-breakpoint
DO $indigo_bootstrap_acc1c13fe63226f7$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='saas_projects_org_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_b0e73113c93b04cb$CREATE INDEX saas_projects_org_idx ON public.saas_projects USING btree (organization_id)$indigo_ddl_b0e73113c93b04cb$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='saas_projects_org_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_b0e73113c93b04cb$CREATE INDEX saas_projects_org_idx ON public.saas_projects USING btree (organization_id)$indigo_expected_b0e73113c93b04cb$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: saas_projects_org_idx';
  END IF;
  
END;$indigo_bootstrap_acc1c13fe63226f7$;

--> statement-breakpoint
DO $indigo_bootstrap_f3df033a71fb000e$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='saas_push_subs_user_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_e0b0d60a7e8412b0$CREATE INDEX saas_push_subs_user_idx ON public.saas_push_subscriptions USING btree (user_id)$indigo_ddl_e0b0d60a7e8412b0$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='saas_push_subs_user_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_e0b0d60a7e8412b0$CREATE INDEX saas_push_subs_user_idx ON public.saas_push_subscriptions USING btree (user_id)$indigo_expected_e0b0d60a7e8412b0$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: saas_push_subs_user_idx';
  END IF;
  
END;$indigo_bootstrap_f3df033a71fb000e$;

--> statement-breakpoint
DO $indigo_bootstrap_8f348d23bd9e784e$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='idx_task_queue_payload_id' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_a1f912cdd2471210$CREATE INDEX idx_task_queue_payload_id ON public.saas_task_queue USING btree (queue, md5((payload ->> 'id'::text)), status)$indigo_ddl_a1f912cdd2471210$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='idx_task_queue_payload_id' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_a1f912cdd2471210$CREATE INDEX idx_task_queue_payload_id ON public.saas_task_queue USING btree (queue, md5((payload ->> 'id'::text)), status)$indigo_expected_a1f912cdd2471210$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: idx_task_queue_payload_id';
  END IF;
  
END;$indigo_bootstrap_8f348d23bd9e784e$;

--> statement-breakpoint
DO $indigo_bootstrap_ce9952d9b451b939$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='idx_task_queue_poll' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_cdd31ae2f60f1b16$CREATE INDEX idx_task_queue_poll ON public.saas_task_queue USING btree (queue, status, run_after)$indigo_ddl_cdd31ae2f60f1b16$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='idx_task_queue_poll' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_cdd31ae2f60f1b16$CREATE INDEX idx_task_queue_poll ON public.saas_task_queue USING btree (queue, status, run_after)$indigo_expected_cdd31ae2f60f1b16$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: idx_task_queue_poll';
  END IF;
  
END;$indigo_bootstrap_ce9952d9b451b939$;

--> statement-breakpoint
DO $indigo_bootstrap_b79e3d0f35c9ce23$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='idx_task_queue_stale' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_ecc87488f23c8085$CREATE INDEX idx_task_queue_stale ON public.saas_task_queue USING btree (status, locked_until)$indigo_ddl_ecc87488f23c8085$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='idx_task_queue_stale' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_ecc87488f23c8085$CREATE INDEX idx_task_queue_stale ON public.saas_task_queue USING btree (status, locked_until)$indigo_expected_ecc87488f23c8085$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: idx_task_queue_stale';
  END IF;
  
END;$indigo_bootstrap_b79e3d0f35c9ce23$;

--> statement-breakpoint
DO $indigo_bootstrap_a6bc4db74b5dd213$DECLARE current_definition text; current_enabled text;
BEGIN
  SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='session_user_id_idx' AND c.relkind='i' INTO current_definition;
  IF current_definition IS NULL THEN
    EXECUTE $indigo_ddl_4a854b6cf93bb117$CREATE INDEX session_user_id_idx ON public.session USING btree (user_id)$indigo_ddl_4a854b6cf93bb117$;
    SELECT pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='session_user_id_idx' AND c.relkind='i' INTO current_definition;
  END IF;
  IF current_definition IS DISTINCT FROM $indigo_expected_4a854b6cf93bb117$CREATE INDEX session_user_id_idx ON public.session USING btree (user_id)$indigo_expected_4a854b6cf93bb117$ THEN
    RAISE EXCEPTION 'Module invariant requires explicit upgrade: session_user_id_idx';
  END IF;
  
END;$indigo_bootstrap_a6bc4db74b5dd213$;
