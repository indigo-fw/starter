-- Keys a superadmin issues to an account that may not make its own, such as staff.
ALTER TABLE public.saas_api_keys
  ADD COLUMN approved_by text,
  ADD COLUMN approved_at timestamp,
  ADD COLUMN read_only boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT saas_api_keys_approval_pair CHECK ((approved_by IS NULL)=(approved_at IS NULL));
