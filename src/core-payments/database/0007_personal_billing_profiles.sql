-- Only a newly created personal profile can be linked. Existing organizations
-- cannot be classified by their current role, display name or member count.
CREATE TABLE public.saas_personal_billing_profiles (
  organization_id text PRIMARY KEY REFERENCES public.organization(id) ON DELETE CASCADE,
  profile_id text UNIQUE NOT NULL REFERENCES public.billing_profiles(id) ON DELETE CASCADE,
  user_id text UNIQUE NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
  registration_id uuid NOT NULL,
  member_id text NOT NULL
);
--> statement-breakpoint
-- Retire provenance permanently on sharing, transfer or role changes, including
-- changes made by Better Auth outside a project router. Rollback restores it.
CREATE FUNCTION public.indigo_retire_personal_billing_member()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND
     ROW(NEW.id, NEW.organization_id, NEW.user_id, NEW.role) IS NOT DISTINCT FROM
     ROW(OLD.id, OLD.organization_id, OLD.user_id, OLD.role) THEN
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM public.saas_personal_billing_profiles WHERE organization_id = OLD.organization_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    DELETE FROM public.saas_personal_billing_profiles WHERE organization_id = NEW.organization_id;
  END IF;
  RETURN NULL;
END;
$fn$;
--> statement-breakpoint
CREATE TRIGGER indigo_retire_personal_billing_member
AFTER INSERT OR UPDATE OR DELETE ON public.member
FOR EACH ROW EXECUTE FUNCTION public.indigo_retire_personal_billing_member();
--> statement-breakpoint
CREATE FUNCTION public.indigo_retire_business_billing_profile()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  DELETE FROM public.saas_personal_billing_profiles WHERE profile_id = OLD.id;
  RETURN NULL;
END;
$fn$;
--> statement-breakpoint
CREATE TRIGGER indigo_retire_business_billing_profile
AFTER UPDATE ON public.billing_profiles
FOR EACH ROW WHEN (
  NEW.organization_id IS DISTINCT FROM OLD.organization_id OR
  NEW.company_registration_id IS NOT NULL OR NEW.vat_id IS NOT NULL OR NEW.tax_exempt
) EXECUTE FUNCTION public.indigo_retire_business_billing_profile();
