CREATE TABLE "cms_age_verification_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"provider" varchar(40) NOT NULL,
	"session_id" varchar(255),
	"status" varchar(20) DEFAULT 'creating' NOT NULL,
	"method" varchar(50),
	"level" smallint,
	"expires_at" timestamp,
	"verified_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "cms_age_verification_status" CHECK ("cms_age_verification_attempts"."status" in ('creating','pending','in_progress','complete','fail','expired','error')),
	CONSTRAINT "cms_age_verification_level" CHECK ("cms_age_verification_attempts"."level" is null or "cms_age_verification_attempts"."level" between 1 and 100),
	CONSTRAINT "cms_age_verification_complete" CHECK ("cms_age_verification_attempts"."status" <> 'complete' or ("cms_age_verification_attempts"."level" is not null and "cms_age_verification_attempts"."verified_at" is not null and "cms_age_verification_attempts"."session_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "cms_user_age_levels" (
	"user_id" text PRIMARY KEY NOT NULL,
	"level" smallint NOT NULL,
	"source" varchar(40) NOT NULL,
	"verified_at" timestamp NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "cms_user_age_level_range" CHECK ("cms_user_age_levels"."level" between 1 and 100)
);
--> statement-breakpoint
ALTER TABLE "cms_age_verification_attempts" ADD CONSTRAINT "cms_age_verification_attempts_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_user_age_levels" ADD CONSTRAINT "cms_user_age_levels_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cms_age_verification_session" ON "cms_age_verification_attempts" USING btree ("provider","session_id");--> statement-breakpoint
CREATE INDEX "cms_age_verification_user" ON "cms_age_verification_attempts" USING btree ("user_id","created_at");--> statement-breakpoint
-- A verified age level only ever rises; erasure deletes the row instead.
CREATE FUNCTION indigo_user_age_level_upgrade_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.level < OLD.level THEN
    RAISE EXCEPTION 'A verified age level cannot be lowered' USING ERRCODE = '23514', CONSTRAINT = 'cms_user_age_level_upgrade_only';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER indigo_user_age_level_upgrade_only BEFORE UPDATE ON "cms_user_age_levels"
FOR EACH ROW EXECUTE FUNCTION indigo_user_age_level_upgrade_only();
--> statement-breakpoint
SELECT indigo_install_user_write_fence('cms_age_verification_attempts', 'user_id');
--> statement-breakpoint
SELECT indigo_install_user_write_fence('cms_user_age_levels', 'user_id');
