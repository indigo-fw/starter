CREATE TABLE public.saas_support_staff_alerts (
 ticket_id text PRIMARY KEY REFERENCES public.saas_tickets(id) ON DELETE CASCADE,
 claimed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
