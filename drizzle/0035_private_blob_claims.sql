CREATE TABLE "cms_private_blob_claims" (
	"user_id" text NOT NULL,
	"scope" varchar(64) NOT NULL,
	"key" varchar(64) NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "cms_private_blob_claims_user_id_scope_key_pk" PRIMARY KEY("user_id","scope","key")
);
--> statement-breakpoint
CREATE INDEX "private_blob_claim_key_idx" ON "cms_private_blob_claims" USING btree ("key");
--> statement-breakpoint
CREATE TRIGGER indigo_user_write_fence BEFORE INSERT OR UPDATE ON cms_private_blob_claims
FOR EACH ROW EXECUTE FUNCTION indigo_guard_owned_write('user_id', '', '', 'content');
