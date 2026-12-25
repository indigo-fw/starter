CREATE TABLE public.saas_membership_decisions (
 id text PRIMARY KEY, user_id text, organization_id text NOT NULL REFERENCES public.organization(id) ON DELETE CASCADE,
 subscription_id text NOT NULL REFERENCES public.saas_subscriptions(id) ON DELETE CASCADE,
 sequence_no integer NOT NULL CHECK(sequence_no>0), action text NOT NULL CHECK(action IN ('cancel','resume','change','bonus','discount','settled')),
 quote text NOT NULL CHECK(length(quote)=64), period_end timestamp NOT NULL,
 next_interval text NOT NULL CHECK(next_interval IN ('monthly','quarterly','yearly')),
 currency text NOT NULL CHECK(currency ~ '^[a-z]{3}$'), next_amount integer NOT NULL CHECK(next_amount>0),
 discounted boolean NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(subscription_id,sequence_no)
);
--> statement-breakpoint
CREATE UNIQUE INDEX saas_membership_once ON public.saas_membership_decisions(user_id) WHERE action IN ('discount','bonus') AND user_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX saas_membership_owner ON public.saas_membership_decisions(user_id,id);
--> statement-breakpoint
CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON public.saas_membership_decisions FOR EACH ROW EXECUTE FUNCTION public.indigo_guard_owned_write('user_id','','','content');
