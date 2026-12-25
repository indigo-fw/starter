ALTER TABLE "user" ADD COLUMN "identity_origin" varchar(12);--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "is_anonymous" boolean;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "registered_at" timestamp;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "registration_id" uuid;--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_identity_lifecycle_shape" CHECK (
  CASE WHEN "user"."identity_origin" IS NULL THEN
    "user"."is_anonymous" IS NULL AND "user"."registered_at" IS NULL AND "user"."registration_id" IS NULL
  ELSE "user"."identity_origin" IN ('native', 'imported') AND "user"."is_anonymous" IS NOT NULL AND
    (("user"."is_anonymous" AND "user"."registered_at" IS NULL AND "user"."registration_id" IS NULL) OR
     (NOT "user"."is_anonymous" AND
       (("user"."registered_at" IS NOT NULL AND "user"."registration_id" IS NOT NULL) OR
        ("user"."identity_origin" = 'imported' AND "user"."registered_at" IS NULL AND "user"."registration_id" IS NULL))))
  END
);
