ALTER TABLE "saas_subscription_checkouts" ADD COLUMN "provider_reference" varchar(255);
--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ADD COLUMN "last_inspection_at" timestamp;
--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ADD COLUMN "last_inspection_state" varchar(20);
--> statement-breakpoint
CREATE UNIQUE INDEX "saas_subscription_checkouts_provider_ref_idx" ON "saas_subscription_checkouts" USING btree ("provider_id","provider_reference");
--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ADD CONSTRAINT "saas_subscription_checkouts_inspection_check" CHECK (("saas_subscription_checkouts"."last_inspection_at" IS NULL AND "saas_subscription_checkouts"."last_inspection_state" IS NULL) OR ("saas_subscription_checkouts"."last_inspection_at" IS NOT NULL AND "saas_subscription_checkouts"."last_inspection_state" IS NOT NULL AND "saas_subscription_checkouts"."last_inspection_state" IN ('pending','unknown','accepted','failed','refunded','trial')));
