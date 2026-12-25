CREATE TABLE public.saas_support_topics (
 ticket_id text PRIMARY KEY REFERENCES public.saas_tickets(id) ON DELETE CASCADE,
 topic text NOT NULL CHECK (topic IN ('general','image','payment','bug','other','account_deletion'))
);
CREATE INDEX saas_support_topics_topic_idx ON public.saas_support_topics(topic,ticket_id);
