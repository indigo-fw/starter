-- Account write fences are owned by the module whose tables they guard.
-- Core keeps the fence functions and fences only its own identity tables;
-- a module installs its fences from its own migration with this helper, so
-- adding or removing a module never edits a core migration.
CREATE FUNCTION indigo_install_user_write_fence(
  table_name text,
  key_column text,
  parent_table text DEFAULT '',
  parent_owner text DEFAULT '',
  mode text DEFAULT 'content'
) RETURNS void
LANGUAGE plpgsql AS $$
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
$$;
