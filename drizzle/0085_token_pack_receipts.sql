CREATE TABLE "saas_token_pack_receipts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text,
	"provider_id" varchar(50) NOT NULL,
	"payment_reference" varchar(255) NOT NULL,
	"checkout_id" uuid,
	"pack_id" varchar(50) NOT NULL,
	"tokens" integer NOT NULL,
	"amount_cents" integer NOT NULL,
	"currency" varchar(3) NOT NULL,
	"paid_at" timestamp NOT NULL,
	"ledger_id" text,
	"refunded_at" timestamp,
	"refund_ledger_id" text,
	"refunded_tokens" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "saas_token_pack_receipts_checkout_id_unique" UNIQUE("checkout_id"),
	CONSTRAINT "saas_token_pack_receipts_ledger_id_unique" UNIQUE("ledger_id"),
	CONSTRAINT "saas_token_pack_receipts_refund_ledger_id_unique" UNIQUE("refund_ledger_id"),
	CONSTRAINT "saas_token_pack_receipts_ledger_check" CHECK (("saas_token_pack_receipts"."ledger_id" IS NOT NULL OR "saas_token_pack_receipts"."refunded_at" IS NOT NULL) AND ("saas_token_pack_receipts"."refund_ledger_id" IS NULL OR "saas_token_pack_receipts"."refunded_at" IS NOT NULL) AND ("saas_token_pack_receipts"."refunded_tokens" = 0 OR "saas_token_pack_receipts"."refund_ledger_id" IS NOT NULL)),
	CONSTRAINT "saas_token_pack_receipts_amount_check" CHECK ("saas_token_pack_receipts"."tokens" > 0 AND "saas_token_pack_receipts"."amount_cents" > 0 AND "saas_token_pack_receipts"."currency" ~ '^[a-z]{3}$' AND "saas_token_pack_receipts"."refunded_tokens" >= 0 AND "saas_token_pack_receipts"."refunded_tokens" <= "saas_token_pack_receipts"."tokens")
);

--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" DROP CONSTRAINT "saas_subscription_checkouts_status_check";
--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" DROP CONSTRAINT "saas_subscription_checkouts_payment_check";
--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ALTER COLUMN "plan_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ALTER COLUMN "interval" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ADD COLUMN "kind" varchar(20) DEFAULT 'subscription' NOT NULL;
--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ADD COLUMN "pack_id" varchar(50);
--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ADD COLUMN "amount_cents" integer;
--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ADD COLUMN "currency" varchar(3);
--> statement-breakpoint
ALTER TABLE "saas_token_pack_receipts" ADD CONSTRAINT "saas_token_pack_receipts_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "saas_token_pack_receipts" ADD CONSTRAINT "saas_token_pack_receipts_checkout_id_saas_subscription_checkouts_id_fk" FOREIGN KEY ("checkout_id") REFERENCES "public"."saas_subscription_checkouts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "saas_token_pack_receipts" ADD CONSTRAINT "saas_token_pack_receipts_ledger_id_saas_token_transactions_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."saas_token_transactions"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "saas_token_pack_receipts" ADD CONSTRAINT "saas_token_pack_receipts_refund_ledger_id_saas_token_transactions_id_fk" FOREIGN KEY ("refund_ledger_id") REFERENCES "public"."saas_token_transactions"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "saas_token_pack_receipts_provider_ref_idx" ON "saas_token_pack_receipts" USING btree ("provider_id","payment_reference");
--> statement-breakpoint
CREATE INDEX "saas_token_pack_receipts_org_idx" ON "saas_token_pack_receipts" USING btree ("organization_id","created_at");
--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ADD CONSTRAINT "saas_subscription_checkouts_kind_check" CHECK (("saas_subscription_checkouts"."kind" = 'subscription' AND "saas_subscription_checkouts"."plan_id" IS NOT NULL AND "saas_subscription_checkouts"."interval" IS NOT NULL AND "saas_subscription_checkouts"."pack_id" IS NULL) OR ("saas_subscription_checkouts"."kind" = 'token_pack' AND "saas_subscription_checkouts"."plan_id" IS NULL AND "saas_subscription_checkouts"."interval" IS NULL AND "saas_subscription_checkouts"."pack_id" IS NOT NULL AND "saas_subscription_checkouts"."amount_cents" IS NOT NULL AND "saas_subscription_checkouts"."currency" IS NOT NULL AND "saas_subscription_checkouts"."amount_cents" > 0 AND "saas_subscription_checkouts"."currency" ~ '^[a-z]{3}$' AND "saas_subscription_checkouts"."expected_allowance" > 0));
--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ADD CONSTRAINT "saas_subscription_checkouts_status_check" CHECK ("saas_subscription_checkouts"."status" IN ('creating','pending','fulfilled','review','failed','refunded'));
--> statement-breakpoint
ALTER TABLE "saas_subscription_checkouts" ADD CONSTRAINT "saas_subscription_checkouts_payment_check" CHECK ("saas_subscription_checkouts"."payment_status" IN ('unknown','accepted','failed','refunded'));
