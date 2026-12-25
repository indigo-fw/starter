CREATE TABLE "saas_billing_continuity" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text,
	"source_key" varchar(96) NOT NULL,
	"state" varchar(20) DEFAULT 'held' NOT NULL,
	"evidence_sha256" varchar(64) NOT NULL,
	"released_at" timestamp(6),
	"release_evidence_sha256" varchar(64),
	"created_at" timestamp(6) DEFAULT now() NOT NULL,
	CONSTRAINT "saas_billing_continuity_state_check" CHECK (("saas_billing_continuity"."state"='held' AND "saas_billing_continuity"."released_at" IS NULL AND "saas_billing_continuity"."release_evidence_sha256" IS NULL) OR ("saas_billing_continuity"."state"='released' AND "saas_billing_continuity"."released_at" IS NOT NULL AND "saas_billing_continuity"."release_evidence_sha256" IS NOT NULL AND "saas_billing_continuity"."release_evidence_sha256" ~ '^[a-f0-9]{64}$')),
	CONSTRAINT "saas_billing_continuity_evidence_check" CHECK ("saas_billing_continuity"."evidence_sha256" ~ '^[a-f0-9]{64}$')
);

--> statement-breakpoint
CREATE TABLE "saas_finite_plan_access" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text,
	"source_key" varchar(96) NOT NULL,
	"plan_id" varchar(50) NOT NULL,
	"state" varchar(20) DEFAULT 'staged' NOT NULL,
	"valid_from" timestamp(6) NOT NULL,
	"valid_until" timestamp(6) NOT NULL,
	"review_after" timestamp(6),
	"observed_at" timestamp(6) NOT NULL,
	"evidence_sha256" varchar(64) NOT NULL,
	"enabled_at" timestamp(6),
	"ended_at" timestamp(6),
	"end_evidence_sha256" varchar(64),
	"native_successor_at" timestamp(6),
	"native_successor_id" uuid,
	"created_at" timestamp(6) DEFAULT now() NOT NULL,
	CONSTRAINT "saas_finite_access_successor_check" CHECK (("saas_finite_plan_access"."native_successor_at" IS NULL) = ("saas_finite_plan_access"."native_successor_id" IS NULL)),
	CONSTRAINT "saas_finite_access_period_check" CHECK ("saas_finite_plan_access"."valid_until" > "saas_finite_plan_access"."valid_from" AND "saas_finite_plan_access"."observed_at" < "saas_finite_plan_access"."valid_until" AND ("saas_finite_plan_access"."review_after" IS NULL OR ("saas_finite_plan_access"."review_after" > "saas_finite_plan_access"."valid_from" AND "saas_finite_plan_access"."review_after" <= "saas_finite_plan_access"."valid_until"))),
	CONSTRAINT "saas_finite_access_evidence_check" CHECK ("saas_finite_plan_access"."evidence_sha256" ~ '^[a-f0-9]{64}$' AND ("saas_finite_plan_access"."end_evidence_sha256" IS NULL OR "saas_finite_plan_access"."end_evidence_sha256" ~ '^[a-f0-9]{64}$')),
	CONSTRAINT "saas_finite_access_state_check" CHECK (("saas_finite_plan_access"."state"='staged' AND "saas_finite_plan_access"."enabled_at" IS NULL AND "saas_finite_plan_access"."ended_at" IS NULL AND "saas_finite_plan_access"."end_evidence_sha256" IS NULL AND "saas_finite_plan_access"."user_id" IS NOT NULL) OR ("saas_finite_plan_access"."state"='enabled' AND "saas_finite_plan_access"."enabled_at" IS NOT NULL AND "saas_finite_plan_access"."ended_at" IS NULL AND "saas_finite_plan_access"."end_evidence_sha256" IS NULL AND "saas_finite_plan_access"."user_id" IS NOT NULL) OR ("saas_finite_plan_access"."state" IN ('revoked','superseded') AND "saas_finite_plan_access"."ended_at" IS NOT NULL AND "saas_finite_plan_access"."end_evidence_sha256" IS NOT NULL))
);

--> statement-breakpoint
ALTER TABLE "saas_billing_continuity" ADD CONSTRAINT "saas_billing_continuity_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "saas_billing_continuity" ADD CONSTRAINT "saas_billing_continuity_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "saas_finite_plan_access" ADD CONSTRAINT "saas_finite_plan_access_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "saas_finite_plan_access" ADD CONSTRAINT "saas_finite_plan_access_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "saas_billing_continuity_source_idx" ON "saas_billing_continuity" USING btree ("organization_id","source_key");
--> statement-breakpoint
CREATE INDEX "saas_billing_continuity_owner_idx" ON "saas_billing_continuity" USING btree ("user_id","id");
--> statement-breakpoint
CREATE INDEX "saas_billing_continuity_held_idx" ON "saas_billing_continuity" USING btree ("organization_id") WHERE "saas_billing_continuity"."state"='held';
--> statement-breakpoint
CREATE UNIQUE INDEX "saas_finite_access_source_idx" ON "saas_finite_plan_access" USING btree ("organization_id","source_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "saas_finite_access_current_idx" ON "saas_finite_plan_access" USING btree ("organization_id") WHERE "saas_finite_plan_access"."state" IN ('staged','enabled');
--> statement-breakpoint
CREATE INDEX "saas_finite_access_owner_idx" ON "saas_finite_plan_access" USING btree ("user_id","id");
