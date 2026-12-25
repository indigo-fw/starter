CREATE TABLE public.saas_support_unread (
 ticket_id text PRIMARY KEY REFERENCES public.saas_tickets(id) ON DELETE CASCADE,
 message_id text NOT NULL UNIQUE REFERENCES public.saas_ticket_messages(id) ON DELETE CASCADE,
 for_staff boolean NOT NULL
);
