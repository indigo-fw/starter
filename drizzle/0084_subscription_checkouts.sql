CREATE TABLE "saas_subscription_checkouts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"provider_id" varchar(50) NOT NULL,
	"plan_id" varchar(50) NOT NULL,
	"interval" varchar(10) NOT NULL,
	"status" varchar(20) NOT NULL,
	"payment_status" varchar(10) DEFAULT 'unknown' NOT NULL,
	"expected_allowance" integer DEFAULT 0 NOT NULL,
	"allowance_credited" boolean DEFAULT false NOT NULL,
	"subscription_id" text,
	"checkout_url" text,
	"processed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "saas_subscription_checkouts_status_check" CHECK ("saas_subscription_checkouts"."status" IN ('creating','pending','fulfilled','review','failed')),
	CONSTRAINT "saas_subscription_checkouts_payment_check" CHECK ("saas_subscription_checkouts"."payment_status" IN ('unknown','accepted','failed')),
	CONSTRAINT "saas_subscription_checkouts_interval_check" CHECK ("saas_subscription_checkouts"."interval" IN ('monthly','quarterly','yearly')),
	CONSTRAINT "saas_subscription_checkouts_allowance_check" CHECK ("saas_subscription_checkouts"."expected_allowance" >= 0)
);

--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ADD CONSTRAINT "saas_subscription_checkouts_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ADD CONSTRAINT "saas_subscription_checkouts_subscription_id_saas_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."saas_subscriptions"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "saas_subscription_checkouts_org_idx" ON "saas_subscription_checkouts" USING btree ("organization_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "saas_subscription_checkouts_pending_idx" ON "saas_subscription_checkouts" USING btree ("organization_id") WHERE "saas_subscription_checkouts"."status" IN ('creating','pending','review');
