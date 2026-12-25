CREATE TABLE "saas_existing_cancellations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"continuity_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text,
	"evidence_sha256" varchar(64) NOT NULL,
	"state" varchar(20) DEFAULT 'requested' NOT NULL,
	"response_sha256" varchar(64),
	"created_at" timestamp(6) DEFAULT now() NOT NULL,
	"updated_at" timestamp(6) DEFAULT now() NOT NULL,
	CONSTRAINT "saas_existing_cancellations_state_check" CHECK ("saas_existing_cancellations"."state" IN ('requested','pending','confirmed','review')),
	CONSTRAINT "saas_existing_cancellations_evidence_check" CHECK ("saas_existing_cancellations"."evidence_sha256" ~ '^[a-f0-9]{64}$' AND ("saas_existing_cancellations"."response_sha256" IS NULL OR "saas_existing_cancellations"."response_sha256" ~ '^[a-f0-9]{64}$'))
);

--> statement-breakpoint
ALTER TABLE "saas_existing_cancellations" ADD CONSTRAINT "saas_existing_cancellations_continuity_id_saas_billing_continuity_id_fk" FOREIGN KEY ("continuity_id") REFERENCES "public"."saas_billing_continuity"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "saas_existing_cancellations" ADD CONSTRAINT "saas_existing_cancellations_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "saas_existing_cancellations" ADD CONSTRAINT "saas_existing_cancellations_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "saas_existing_cancellations_hold_idx" ON "saas_existing_cancellations" USING btree ("continuity_id");
