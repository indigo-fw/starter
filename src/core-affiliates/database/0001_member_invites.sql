-- Member invites are deliberately separate from partner codes and commissions.
CREATE TABLE public.saas_member_invites (
  owner_id text PRIMARY KEY REFERENCES public."user"(id) ON DELETE CASCADE,
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Za-z0-9_-]{24}$'),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
--> statement-breakpoint
CREATE TABLE public.saas_invite_claims (
  friend_id text PRIMARY KEY REFERENCES public."user"(id) ON DELETE CASCADE,
  inviter_id text NOT NULL REFERENCES public.saas_member_invites(owner_id) ON DELETE CASCADE,
  registration_id uuid NOT NULL UNIQUE,
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (friend_id <> inviter_id)
);
--> statement-breakpoint
CREATE INDEX saas_invite_claims_inviter ON public.saas_invite_claims(inviter_id);
--> statement-breakpoint
CREATE TABLE public.saas_invite_rewards (
  id uuid PRIMARY KEY,
  friend_id text NOT NULL UNIQUE REFERENCES public.saas_invite_claims(friend_id) ON DELETE CASCADE,
  owner_org text NOT NULL,
  friend_org text NOT NULL,
  CHECK (owner_org<>friend_org),
  receipt_hash text UNIQUE NOT NULL CHECK (receipt_hash ~ '^[a-f0-9]{64}$'),
  kind text NOT NULL CHECK (kind IN ('paid','free','capped')),
  tokens integer NOT NULL CHECK (tokens BETWEEN 0 AND 10000),
  days integer NOT NULL CHECK (days BETWEEN 0 AND 90),
  friend_tokens integer NOT NULL CHECK (friend_tokens BETWEEN 0 AND 10000),
  awarded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reversed_at timestamptz,
  CHECK ((kind='free' AND (days>0 OR reversed_at IS NOT NULL)) OR (kind='paid' AND days=0) OR (kind='capped' AND days=0 AND tokens=0))
);
--> statement-breakpoint
CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.saas_member_invites FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_owned_write('owner_id','','','content');
--> statement-breakpoint
CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.saas_invite_claims FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_owned_write('friend_id','','','content');
--> statement-breakpoint
CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.saas_invite_rewards FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_owned_write('friend_id','','','content');
--> statement-breakpoint
CREATE TABLE public.saas_invite_access (
  owner_id text PRIMARY KEY REFERENCES public.saas_member_invites(owner_id) ON DELETE CASCADE,
  organization_id text NOT NULL UNIQUE REFERENCES public.organization(id) ON DELETE CASCADE,
  valid_until timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.saas_invite_access FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_owned_write('owner_id','','','content');
