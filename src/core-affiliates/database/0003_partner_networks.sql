-- Partner codes without an account here. An outside network pays these partners.
CREATE TABLE public.saas_partner_codes (
  code varchar(255) PRIMARY KEY CHECK (btrim(code)<>''),
  network varchar(40),
  offer_id varchar(50),
  created_at timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC')
);
--> statement-breakpoint
-- What was reported to a network. One row per member, event and payment, so nothing is sent twice.
CREATE TABLE public.saas_partner_events (
  user_id text NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
  kind varchar(20) NOT NULL CHECK (kind IN ('signup','verified','sale','refund')),
  reference text NOT NULL DEFAULT '',
  code varchar(255) NOT NULL REFERENCES public.saas_partner_codes(code) ON DELETE CASCADE,
  network varchar(40),
  amount_cents integer CHECK (amount_cents>0),
  currency varchar(10),
  rebill boolean NOT NULL DEFAULT false,
  plan varchar(50),
  status varchar(20) NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','skipped','failed')),
  attempts integer NOT NULL DEFAULT 0,
  error varchar(200),
  created_at timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  next_at timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  PRIMARY KEY (user_id,kind,reference),
  CHECK ((kind IN ('sale','refund'))=(amount_cents IS NOT NULL AND currency IS NOT NULL AND reference<>''))
);
--> statement-breakpoint
CREATE INDEX saas_partner_events_due ON public.saas_partner_events(next_at) WHERE status='queued';
--> statement-breakpoint
CREATE INDEX saas_partner_events_code ON public.saas_partner_events(code,created_at DESC);
