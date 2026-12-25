ALTER TABLE "saas_token_balances" ADD COLUMN "plan_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "saas_token_transactions" ADD COLUMN "reverses_transaction_id" text;--> statement-breakpoint
ALTER TABLE "saas_token_transactions" ADD CONSTRAINT "saas_token_transactions_reverses_transaction_id_unique" UNIQUE("reverses_transaction_id");
