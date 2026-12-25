CREATE TABLE "cms_site_members" (
	"user_id" text NOT NULL,
	"site_id" varchar(40) NOT NULL,
	"first_seen_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "cms_site_members_user_id_site_id_pk" PRIMARY KEY("user_id","site_id"),
	CONSTRAINT "cms_site_member_site" CHECK ("cms_site_members"."site_id" ~ '^[a-z][a-z0-9-]{1,39}$')
);
--> statement-breakpoint
ALTER TABLE "cms_site_members" ADD CONSTRAINT "cms_site_members_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
SELECT indigo_install_user_write_fence('cms_site_members', 'user_id');
