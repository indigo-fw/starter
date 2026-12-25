-- Proof of age given before this moment no longer counts. Staff ask for a new check, never lower a level.
CREATE TABLE public.cms_age_rechecks (
  user_id text PRIMARY KEY REFERENCES public."user"(id) ON DELETE CASCADE,
  requested_at timestamp NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC')
);
--> statement-breakpoint
CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.cms_age_rechecks FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_owned_write('user_id','','','content');
