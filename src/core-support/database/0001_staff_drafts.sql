CREATE TABLE public.saas_support_staff_drafts (
 ticket_id text PRIMARY KEY REFERENCES public.saas_tickets(id) ON DELETE CASCADE,
 revision uuid NOT NULL UNIQUE,
 drafted_by_id text NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
 edited_by_id text NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
 body text NOT NULL CHECK (length(body) BETWEEN 1 AND 5000),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
--> statement-breakpoint
CREATE TABLE public.saas_support_reply_authorship (
 message_id text PRIMARY KEY REFERENCES public.saas_ticket_messages(id) ON DELETE CASCADE,
 revision uuid NOT NULL UNIQUE,
 drafted_by_id text REFERENCES public."user"(id) ON DELETE SET NULL,
 edited_by_id text REFERENCES public."user"(id) ON DELETE SET NULL
);
