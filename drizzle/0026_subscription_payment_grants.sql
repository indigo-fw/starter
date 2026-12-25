CREATE TABLE "saas_subscription_payment_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"provider_id" varchar(50) NOT NULL,
	"payment_reference" varchar(255) NOT NULL,
	"organization_id" text NOT NULL,
	"subscription_id" text NOT NULL,
	"plan_id" varchar(50) NOT NULL,
	"interval" varchar(10) NOT NULL,
	"period_start" timestamp NOT NULL,
	"period_end" timestamp NOT NULL,
	"amount_cents" integer NOT NULL,
	"currency" varchar(3) NOT NULL,
	"paid_at" timestamp NOT NULL,
	"token_amount" integer NOT NULL,
	"token_bucket" varchar(10) NOT NULL,
	"ledger_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "saas_subscription_payment_grants_ledger_id_unique" UNIQUE("ledger_id")
);
--> statement-breakpoint
ALTER TABLE "saas_subscription_payment_grants" ADD CONSTRAINT "saas_subscription_payment_grants_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_subscription_payment_grants" ADD CONSTRAINT "saas_subscription_payment_grants_subscription_id_saas_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."saas_subscriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "saas_subscription_payment_grants_receipt_idx" ON "saas_subscription_payment_grants" USING btree ("provider_id","payment_reference");--> statement-breakpoint
CREATE INDEX "saas_subscription_payment_grants_term_idx" ON "saas_subscription_payment_grants" USING btree ("subscription_id","period_start","period_end");
