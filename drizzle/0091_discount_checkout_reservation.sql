ALTER TABLE "saas_subscription_checkouts" ADD COLUMN "discount_usage_id" text;--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ADD CONSTRAINT "saas_subscription_checkouts_discount_usage_id_saas_discount_usages_id_fk" FOREIGN KEY ("discount_usage_id") REFERENCES "public"."saas_discount_usages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "saas_subscription_checkouts_discount_usage_idx" ON "saas_subscription_checkouts" USING btree ("discount_usage_id");
