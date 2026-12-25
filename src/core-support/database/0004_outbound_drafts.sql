CREATE TABLE public.saas_support_outbound_drafts(
 user_id text PRIMARY KEY REFERENCES public."user"(id) ON DELETE CASCADE,
 organization_id text NOT NULL REFERENCES public.organization(id) ON DELETE CASCADE,
 registration_id uuid NOT NULL,
 revision uuid UNIQUE NOT NULL,
 drafted_by_id text NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
 edited_by_id text NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
 subject text NOT NULL CHECK(length(subject) BETWEEN 1 AND 255),
 body text NOT NULL CHECK(length(body) BETWEEN 1 AND 5000),
 CHECK(user_id<>drafted_by_id AND user_id<>edited_by_id)
);
--> statement-breakpoint
CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.saas_support_outbound_drafts FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_owned_write('user_id','','','content');
