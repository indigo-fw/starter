CREATE TABLE "cms_user_write_fences" (
	"user_id" text PRIMARY KEY NOT NULL,
	"blocked_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);

--> statement-breakpoint
CREATE FUNCTION indigo_assert_user_writable(subject_id text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE blocked timestamp;
BEGIN
  IF subject_id IS NULL OR current_setting('indigo.erasure_subject', true) = subject_id THEN RETURN; END IF;
  INSERT INTO public.cms_user_write_fences(user_id) VALUES (subject_id) ON CONFLICT DO NOTHING;
  SELECT blocked_at INTO blocked FROM public.cms_user_write_fences WHERE user_id = subject_id FOR SHARE;
  IF blocked IS NOT NULL THEN
    RAISE EXCEPTION 'Account data writes are disabled during erasure' USING ERRCODE = '23514', CONSTRAINT = 'indigo_user_erasure_fence';
  END IF;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION indigo_guard_owned_write() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE next_owner text; prior_owner text; next_key text; prior_key text;
BEGIN
  next_key := to_jsonb(NEW)->>TG_ARGV[0];
  IF TG_OP = 'UPDATE' THEN prior_key := to_jsonb(OLD)->>TG_ARGV[0]; END IF;
  IF TG_ARGV[1] = '' THEN
    next_owner := next_key; prior_owner := prior_key;
  ELSE
    EXECUTE format('SELECT %I FROM public.%I WHERE id = $1 LIMIT 1', TG_ARGV[2], TG_ARGV[1]) INTO next_owner USING next_key;
    IF TG_OP = 'UPDATE' THEN
      EXECUTE format('SELECT %I FROM public.%I WHERE id = $1 LIMIT 1', TG_ARGV[2], TG_ARGV[1]) INTO prior_owner USING prior_key;
    END IF;
  END IF;
  -- Existing response/voice journals must still record settlement after the fence.
  IF TG_OP = 'UPDATE' AND TG_ARGV[3] = 'settlement'
    AND next_key IS NOT DISTINCT FROM prior_key
    AND next_owner IS NOT DISTINCT FROM prior_owner
    AND (to_jsonb(NEW)->'id') IS NOT DISTINCT FROM (to_jsonb(OLD)->'id')
    AND (to_jsonb(NEW)->'conversation_id') IS NOT DISTINCT FROM (to_jsonb(OLD)->'conversation_id')
    AND (to_jsonb(NEW)->'character_id') IS NOT DISTINCT FROM (to_jsonb(OLD)->'character_id')
    AND (to_jsonb(NEW)->'organization_id') IS NOT DISTINCT FROM (to_jsonb(OLD)->'organization_id')
    AND (to_jsonb(NEW)->'history_version') IS NOT DISTINCT FROM (to_jsonb(OLD)->'history_version') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN PERFORM public.indigo_assert_user_writable(prior_owner); END IF;
  PERFORM public.indigo_assert_user_writable(next_owner);
  RETURN NEW;
END;
$$;

--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('public.user') IS NOT NULL THEN
    CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON "user"
      FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('id', '', '', 'content');
  END IF;
END $$;

--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('public.session') IS NOT NULL THEN
    CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON "session"
      FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content');
  END IF;
END $$;

--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('public.account') IS NOT NULL THEN
    CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON "account"
      FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content');
  END IF;
END $$;

--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('public.oauth_access_token') IS NOT NULL THEN
    CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON "oauth_access_token"
      FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content');
  END IF;
END $$;

--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('public.oauth_consent') IS NOT NULL THEN
    CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON "oauth_consent"
      FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content');
  END IF;
END $$;

--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('public.cms_user_preferences') IS NOT NULL THEN
    CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON "cms_user_preferences"
      FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content');
  END IF;
END $$;
