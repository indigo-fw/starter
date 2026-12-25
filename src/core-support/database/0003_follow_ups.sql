CREATE TABLE public.saas_support_follow_ups (
 ticket_id text PRIMARY KEY REFERENCES public.saas_tickets(id) ON DELETE CASCADE,
 revision uuid NOT NULL UNIQUE,
 starred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
