ALTER TABLE public.saas_membership_decisions
  ADD COLUMN cancellation_reason text,
  ADD COLUMN cancellation_note varchar(2000),
  ADD CONSTRAINT saas_membership_feedback_scope CHECK (
    (cancellation_reason IS NULL AND cancellation_note IS NULL)
    OR (action = 'cancel' AND user_id IS NOT NULL
      AND (cancellation_reason IS NULL OR cancellation_reason IN
        ('too_expensive','not_using','not_personal','technical_issues','found_another','other'))
      AND (cancellation_note IS NULL OR length(btrim(cancellation_note)) > 0))
  );
