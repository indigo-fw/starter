CREATE TABLE public.saas_support_files (
 id uuid PRIMARY KEY,
 uploader_id text REFERENCES public."user"(id) ON DELETE SET NULL,
 target_id text REFERENCES public.saas_tickets(id) ON DELETE CASCADE,
 message_id text UNIQUE REFERENCES public.saas_ticket_messages(id) ON DELETE CASCADE,
 staff boolean NOT NULL,
 mime text NOT NULL CHECK(mime IN ('image/jpeg','image/webp','image/png','image/gif','video/mp4','video/webm','text/plain')),
 size_bytes integer NOT NULL CHECK(size_bytes BETWEEN 1 AND 52428800),
 digest text NOT NULL CHECK(length(digest)=64),
 content bytea NOT NULL CHECK(octet_length(content)=size_bytes),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK (NOT staff OR target_id IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX saas_support_files_rate ON public.saas_support_files(uploader_id,created_at);
--> statement-breakpoint
CREATE INDEX saas_support_files_expiry ON public.saas_support_files(created_at) WHERE message_id IS NULL;
