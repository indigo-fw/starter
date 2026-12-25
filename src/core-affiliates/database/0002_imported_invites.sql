-- Links printed by an earlier application keep working. New links stay long and random.
ALTER TABLE public.saas_member_invites DROP CONSTRAINT saas_member_invites_code_check;
--> statement-breakpoint
ALTER TABLE public.saas_member_invites ADD CONSTRAINT saas_member_invites_code_check
  CHECK (code ~ '^([A-Za-z0-9_-]{24}|[a-z0-9]{8})$');
--> statement-breakpoint
-- The earlier application already settled this friend, so no reward may be granted here.
ALTER TABLE public.saas_invite_claims ADD COLUMN settled_elsewhere boolean NOT NULL DEFAULT false;
