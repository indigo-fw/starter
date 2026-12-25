CREATE TYPE "public"."saas_transaction_type" AS ENUM('payment', 'authorization', 'capture', 'refund', 'void');--> statement-breakpoint
CREATE TYPE "public"."booking_service_status" AS ENUM('draft', 'published', 'archived');--> statement-breakpoint
CREATE TYPE "public"."booking_service_type" AS ENUM('appointment', 'class', 'resource', 'event');--> statement-breakpoint
CREATE TYPE "public"."booking_reminder_status" AS ENUM('scheduled', 'sent', 'failed');--> statement-breakpoint
CREATE TYPE "public"."booking_status" AS ENUM('pending', 'confirmed', 'in_progress', 'completed', 'cancelled', 'no_show');--> statement-breakpoint
CREATE TABLE "account" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp,
	"refresh_token_expires_at" timestamp,
	"scope" text,
	"password" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	"active_organization_id" text,
	CONSTRAINT "session_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"role" varchar(20) DEFAULT 'user' NOT NULL,
	"banned" boolean DEFAULT false NOT NULL,
	"ban_reason" text,
	"ban_expires" timestamp,
	"lang" varchar(2),
	"country" varchar(2),
	"state" varchar(50),
	"timezone" varchar(50),
	"preferred_currency" varchar(3),
	"last_ip" varchar(45),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "user_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "cms_content_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"content_type" varchar(30) NOT NULL,
	"content_id" uuid NOT NULL,
	"snapshot" jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cms_options" (
	"key" varchar(255) PRIMARY KEY NOT NULL,
	"value" jsonb,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cms_post_attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid,
	"filename" varchar(255) NOT NULL,
	"filepath" varchar(1024) NOT NULL,
	"file_type" smallint NOT NULL,
	"mime_type" varchar(100) NOT NULL,
	"file_size" integer NOT NULL,
	"alt_text" varchar(255),
	"uploaded_by_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "cms_posts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" smallint NOT NULL,
	"status" smallint NOT NULL,
	"lang" varchar(2) NOT NULL,
	"slug" varchar(255) NOT NULL,
	"title" varchar(255) NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"meta_description" text,
	"seo_title" varchar(100),
	"featured_image" varchar(1024),
	"featured_image_alt" varchar(500),
	"json_ld" text,
	"noindex" boolean DEFAULT false NOT NULL,
	"published_at" timestamp,
	"preview_token" varchar(64),
	"translation_group" uuid,
	"fallback_to_default" boolean,
	"parent_id" uuid,
	"author_id" text,
	"search_vector" "tsvector",
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "cms_slug_redirects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"old_slug" varchar(255) NOT NULL,
	"content_type" varchar(30) NOT NULL,
	"content_id" uuid NOT NULL,
	"url_prefix" varchar(50) NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cms_categories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(255) NOT NULL,
	"slug" varchar(255) NOT NULL,
	"lang" varchar(2) DEFAULT 'en' NOT NULL,
	"title" varchar(255) NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"icon" varchar(255),
	"meta_description" text,
	"seo_title" varchar(255),
	"order" smallint DEFAULT 0 NOT NULL,
	"status" smallint DEFAULT 0 NOT NULL,
	"published_at" timestamp,
	"noindex" boolean DEFAULT false NOT NULL,
	"fallback_to_default" boolean,
	"translation_group" uuid,
	"json_ld" text,
	"preview_token" varchar(64),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "cms_media" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"filename" varchar(255) NOT NULL,
	"filepath" varchar(1024) NOT NULL,
	"file_type" smallint NOT NULL,
	"mime_type" varchar(100) NOT NULL,
	"file_size" integer NOT NULL,
	"title" varchar(255),
	"alt_text" varchar(255),
	"description" text,
	"width" integer,
	"height" integer,
	"thumbnail_path" varchar(1024),
	"medium_path" varchar(1024),
	"blur_data_url" text,
	"uploaded_by_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "cms_terms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"taxonomy_id" varchar(50) NOT NULL,
	"name" varchar(255) NOT NULL,
	"slug" varchar(255) NOT NULL,
	"lang" varchar(2) DEFAULT 'en' NOT NULL,
	"status" smallint DEFAULT 1 NOT NULL,
	"order" smallint DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now(),
	"deleted_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "cms_term_relationships" (
	"object_id" uuid NOT NULL,
	"term_id" uuid NOT NULL,
	"taxonomy_id" varchar(50) NOT NULL,
	CONSTRAINT "cms_term_relationships_object_id_term_id_taxonomy_id_pk" PRIMARY KEY("object_id","term_id","taxonomy_id")
);
--> statement-breakpoint
CREATE TABLE "cms_menu_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"menu_id" uuid NOT NULL,
	"parent_id" uuid,
	"label" varchar(255) NOT NULL,
	"url" varchar(1024),
	"content_type" varchar(30),
	"content_id" uuid,
	"open_in_new_tab" boolean DEFAULT false NOT NULL,
	"order" smallint DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cms_menus" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(255) NOT NULL,
	"slug" varchar(255) NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cms_audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text,
	"action" varchar(30) NOT NULL,
	"entity_type" varchar(30) NOT NULL,
	"entity_id" uuid NOT NULL,
	"entity_title" varchar(255),
	"metadata" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cms_webhooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(255) NOT NULL,
	"url" varchar(1024) NOT NULL,
	"secret" varchar(255) NOT NULL,
	"events" jsonb NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cms_custom_field_definitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(100) NOT NULL,
	"slug" varchar(100) NOT NULL,
	"field_type" varchar(30) NOT NULL,
	"options" jsonb,
	"content_types" jsonb NOT NULL,
	"sort_order" smallint DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "cms_custom_field_definitions_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "cms_custom_field_values" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"field_definition_id" uuid NOT NULL,
	"content_type" varchar(30) NOT NULL,
	"content_id" uuid NOT NULL,
	"value" jsonb
);
--> statement-breakpoint
CREATE TABLE "cms_form_submissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"form_id" uuid NOT NULL,
	"data" jsonb NOT NULL,
	"ip" varchar(45),
	"user_agent" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cms_forms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(255) NOT NULL,
	"slug" varchar(255) NOT NULL,
	"fields" jsonb NOT NULL,
	"recipient_email" varchar(255),
	"success_message" text DEFAULT 'Thank you!',
	"honeypot_field" varchar(50),
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "cms_forms_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "cms_portfolio" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(255) NOT NULL,
	"slug" varchar(255) NOT NULL,
	"lang" varchar(2) DEFAULT 'en' NOT NULL,
	"title" varchar(255) NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"status" smallint DEFAULT 0 NOT NULL,
	"published_at" timestamp,
	"meta_description" text,
	"seo_title" varchar(255),
	"noindex" boolean DEFAULT false NOT NULL,
	"preview_token" varchar(64),
	"translation_group" uuid,
	"fallback_to_default" boolean,
	"featured_image" text,
	"featured_image_alt" varchar(255),
	"client_name" varchar(255),
	"project_url" varchar(1024),
	"tech_stack" jsonb DEFAULT '[]'::jsonb,
	"completed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "cms_showcase" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" varchar(255) NOT NULL,
	"slug" varchar(255) NOT NULL,
	"lang" varchar(2) DEFAULT 'en' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"card_type" varchar(20) DEFAULT 'richtext' NOT NULL,
	"variant" varchar(20) DEFAULT 'full' NOT NULL,
	"media_url" text,
	"thumbnail_url" text,
	"status" smallint DEFAULT 0 NOT NULL,
	"sort_order" smallint DEFAULT 0 NOT NULL,
	"published_at" timestamp,
	"meta_description" text,
	"seo_title" varchar(255),
	"noindex" boolean DEFAULT false NOT NULL,
	"preview_token" varchar(64),
	"translation_group" uuid,
	"fallback_to_default" boolean,
	"created_by" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "cms_reactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"content_type" varchar(50) NOT NULL,
	"content_id" uuid NOT NULL,
	"reaction_type" varchar(10) NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cms_translations" (
	"id" serial PRIMARY KEY NOT NULL,
	"hash" char(64) NOT NULL,
	"lang_from" varchar(10) NOT NULL,
	"lang_to" varchar(10) NOT NULL,
	"text_original" text NOT NULL,
	"text_translated" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "cms_translations_hash_unique" UNIQUE("hash")
);
--> statement-breakpoint
CREATE TABLE "cms_user_preferences" (
	"user_id" text PRIMARY KEY NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "invitation" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"email" text NOT NULL,
	"role" text DEFAULT 'member',
	"status" text DEFAULT 'pending' NOT NULL,
	"inviter_id" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "member" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "organization" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"logo" text,
	"metadata" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp,
	CONSTRAINT "organization_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "saas_notifications" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"org_id" text,
	"type" varchar(20) DEFAULT 'info' NOT NULL,
	"category" varchar(30) DEFAULT 'system' NOT NULL,
	"title" varchar(200) NOT NULL,
	"body" text NOT NULL,
	"action_url" text,
	"read" boolean DEFAULT false NOT NULL,
	"read_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "saas_projects" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" varchar(255) NOT NULL,
	"description" text,
	"status" varchar(30) DEFAULT 'active' NOT NULL,
	"created_by_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "saas_task_queue" (
	"id" text PRIMARY KEY NOT NULL,
	"queue" varchar(100) NOT NULL,
	"payload" jsonb NOT NULL,
	"status" varchar(20) DEFAULT 'pending' NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"run_after" timestamp DEFAULT now() NOT NULL,
	"locked_until" timestamp,
	"last_error" text,
	"result" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cms_webhook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"webhook_id" uuid NOT NULL,
	"event" varchar(100) NOT NULL,
	"status" varchar(20) NOT NULL,
	"status_code" integer,
	"error" text,
	"duration_ms" integer,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "saas_push_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"endpoint" text NOT NULL,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "saas_push_subs_endpoint_uniq" UNIQUE("endpoint")
);
--> statement-breakpoint
CREATE TABLE "saas_payment_transactions" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text,
	"provider_id" varchar(50) NOT NULL,
	"provider_tx_id" text,
	"amount_cents" integer NOT NULL,
	"currency" varchar(10) DEFAULT 'usd' NOT NULL,
	"status" varchar(30) DEFAULT 'pending' NOT NULL,
	"plan_id" varchar(50),
	"interval" varchar(10),
	"discount_code_id" text,
	"discount_amount_cents" integer DEFAULT 0 NOT NULL,
	"raw_request" jsonb,
	"raw_response" jsonb,
	"transaction_type" "saas_transaction_type" DEFAULT 'payment' NOT NULL,
	"payment_intent_id" text,
	"payment_method_id" text,
	"authorized_amount_cents" integer,
	"captured_amount_cents" integer,
	"authorization_expires_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "saas_subscription_events" (
	"id" text PRIMARY KEY NOT NULL,
	"provider_id" varchar(50) DEFAULT 'stripe' NOT NULL,
	"provider_event_id" text NOT NULL,
	"type" varchar(100) NOT NULL,
	"data" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "saas_subscription_events_provider_event_id_unique" UNIQUE("provider_event_id")
);
--> statement-breakpoint
CREATE TABLE "billing_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"legal_name" varchar(255) NOT NULL,
	"company_registration_id" varchar(100),
	"vat_id" varchar(50),
	"tax_exempt" boolean DEFAULT false NOT NULL,
	"invoice_email" varchar(255),
	"phone" varchar(30),
	"address_1" varchar(255),
	"address_2" varchar(255),
	"city" varchar(100),
	"state" varchar(100),
	"postal_code" varchar(20),
	"country" varchar(2),
	"default_currency" varchar(3) DEFAULT 'EUR' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "billing_profiles_organization_id_unique" UNIQUE("organization_id")
);
--> statement-breakpoint
CREATE TABLE "saas_discount_codes" (
	"id" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"discount_type" varchar(30) NOT NULL,
	"discount_value" integer,
	"trial_days" integer,
	"trial_price_cents" integer,
	"plan_specific_discounts" jsonb,
	"max_uses" integer,
	"current_uses" integer DEFAULT 0 NOT NULL,
	"max_uses_per_user" integer DEFAULT 1 NOT NULL,
	"valid_from" timestamp,
	"valid_until" timestamp,
	"time_limit_hours" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "saas_discount_codes_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "saas_discount_usages" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"discount_code_id" text NOT NULL,
	"plan_id" varchar(50),
	"applied_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp,
	"used_at" timestamp,
	"removed_at" timestamp,
	"transaction_id" text
);
--> statement-breakpoint
CREATE TABLE "saas_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"provider_id" varchar(50) DEFAULT 'stripe' NOT NULL,
	"provider_customer_id" text NOT NULL,
	"provider_subscription_id" text,
	"provider_price_id" text,
	"plan_id" varchar(50) DEFAULT 'free' NOT NULL,
	"status" varchar(30) DEFAULT 'active' NOT NULL,
	"current_period_start" timestamp,
	"current_period_end" timestamp,
	"cancel_at_period_end" boolean DEFAULT false NOT NULL,
	"trial_end" timestamp,
	"grace_period_ends_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "saas_subscriptions_provider_subscription_id_unique" UNIQUE("provider_subscription_id")
);
--> statement-breakpoint
CREATE TABLE "saas_token_balances" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"balance" integer DEFAULT 0 NOT NULL,
	"lifetime_added" integer DEFAULT 0 NOT NULL,
	"lifetime_used" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "saas_token_balances_organization_id_unique" UNIQUE("organization_id")
);
--> statement-breakpoint
CREATE TABLE "saas_token_transactions" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"amount" integer NOT NULL,
	"balance_after" integer NOT NULL,
	"reason" varchar(100) NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cms_docs" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" varchar(500) NOT NULL,
	"locale" varchar(10) DEFAULT 'en' NOT NULL,
	"title" varchar(255) NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"body_text" text DEFAULT '' NOT NULL,
	"section" varchar(255),
	"sort_order" integer DEFAULT 0 NOT NULL,
	"parent_id" text,
	"meta_title" varchar(255),
	"meta_description" varchar(500),
	"metadata" jsonb,
	"status" varchar(20) DEFAULT 'published' NOT NULL,
	"search_vector" "tsvector",
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cms_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"target_type" varchar(50) NOT NULL,
	"target_id" uuid NOT NULL,
	"parent_id" uuid,
	"user_id" uuid,
	"author_name" varchar(100),
	"content" text NOT NULL,
	"status" smallint DEFAULT 1 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "activity_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" uuid,
	"actor_type" varchar(20) DEFAULT 'user' NOT NULL,
	"action" varchar(100) NOT NULL,
	"target_type" varchar(50),
	"target_id" uuid,
	"target_label" varchar(255),
	"metadata" jsonb,
	"organization_id" uuid,
	"is_public" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "saas_support_chat_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"role" varchar(20) NOT NULL,
	"body" text NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "saas_support_chat_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"visitor_id" text NOT NULL,
	"user_id" text,
	"email" varchar(255),
	"status" varchar(30) DEFAULT 'ai_active' NOT NULL,
	"ticket_id" text,
	"subject" varchar(255),
	"metadata" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"closed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "saas_ticket_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"user_id" text NOT NULL,
	"is_staff" boolean DEFAULT false NOT NULL,
	"body" text NOT NULL,
	"attachments" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "saas_tickets" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"subject" varchar(255) NOT NULL,
	"status" varchar(30) DEFAULT 'open' NOT NULL,
	"priority" varchar(20) DEFAULT 'normal' NOT NULL,
	"assigned_to" text,
	"source" varchar(20) DEFAULT 'form' NOT NULL,
	"chat_session_id" text,
	"satisfaction" varchar(20),
	"satisfaction_comment" text,
	"closed_at" timestamp,
	"resolved_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "saas_affiliate_events" (
	"id" text PRIMARY KEY NOT NULL,
	"affiliate_id" text NOT NULL,
	"referral_id" text,
	"type" varchar(30) NOT NULL,
	"amount_cents" integer,
	"metadata" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "saas_affiliates" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"code" varchar(50) NOT NULL,
	"commission_percent" integer DEFAULT 20 NOT NULL,
	"status" varchar(20) DEFAULT 'active' NOT NULL,
	"total_referrals" integer DEFAULT 0 NOT NULL,
	"total_earnings_cents" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "saas_affiliates_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "saas_affiliates_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "saas_referrals" (
	"id" text PRIMARY KEY NOT NULL,
	"affiliate_id" text NOT NULL,
	"referred_user_id" text NOT NULL,
	"referred_org_id" text,
	"status" varchar(20) DEFAULT 'pending' NOT NULL,
	"converted_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "saas_referrals_referred_user_id_unique" UNIQUE("referred_user_id")
);
--> statement-breakpoint
CREATE TABLE "saas_user_acquisitions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"ref_code" varchar(255),
	"utm_source" varchar(255),
	"utm_medium" varchar(255),
	"utm_campaign" varchar(500),
	"extra" jsonb,
	"captured_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "saas_user_acquisitions_user_id_unique" UNIQUE("user_id")
);
--> statement-breakpoint
CREATE TABLE "cms_author_relationships" (
	"object_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"content_type" varchar(50) NOT NULL,
	"order" smallint DEFAULT 0 NOT NULL,
	CONSTRAINT "cms_author_relationships_object_id_author_id_content_type_pk" PRIMARY KEY("object_id","author_id","content_type")
);
--> statement-breakpoint
CREATE TABLE "cms_authors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text,
	"name" varchar(255) NOT NULL,
	"slug" varchar(255) NOT NULL,
	"bio" text,
	"avatar" varchar(1024),
	"social_urls" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "saas_api_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"created_by" text NOT NULL,
	"name" varchar(255) NOT NULL,
	"key_hash" text NOT NULL,
	"prefix" varchar(20) NOT NULL,
	"scopes" jsonb,
	"status" varchar(20) DEFAULT 'active' NOT NULL,
	"last_used_at" timestamp,
	"expires_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "saas_api_keys_prefix_uniq" UNIQUE("prefix")
);
--> statement-breakpoint
CREATE TABLE "saas_api_request_logs" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"api_key_id" text NOT NULL,
	"method" varchar(10) NOT NULL,
	"path" varchar(500) NOT NULL,
	"status_code" integer NOT NULL,
	"response_time_ms" integer,
	"ip_address" varchar(50),
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "booking_services" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"type" "booking_service_type" DEFAULT 'appointment' NOT NULL,
	"status" "booking_service_status" DEFAULT 'draft' NOT NULL,
	"name" varchar(255) NOT NULL,
	"slug" varchar(255) NOT NULL,
	"description" text,
	"short_description" varchar(500),
	"duration_minutes" integer DEFAULT 60 NOT NULL,
	"buffer_minutes" integer DEFAULT 0 NOT NULL,
	"price_cents" integer DEFAULT 0 NOT NULL,
	"currency" varchar(3) DEFAULT 'EUR' NOT NULL,
	"max_capacity" integer DEFAULT 1 NOT NULL,
	"requires_approval" boolean DEFAULT false NOT NULL,
	"min_advance_hours" integer,
	"max_advance_hours" integer,
	"cancellation_deadline_hours" integer,
	"location" varchar(500),
	"timezone" varchar(100) DEFAULT 'UTC' NOT NULL,
	"featured_image" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "booking_overrides" (
	"id" text PRIMARY KEY NOT NULL,
	"service_id" text NOT NULL,
	"date" varchar(10) NOT NULL,
	"is_unavailable" boolean DEFAULT false NOT NULL,
	"start_time" varchar(5),
	"end_time" varchar(5),
	"reason" varchar(255),
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "booking_schedules" (
	"id" text PRIMARY KEY NOT NULL,
	"service_id" text NOT NULL,
	"day_of_week" integer NOT NULL,
	"start_time" varchar(5) NOT NULL,
	"end_time" varchar(5) NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "booking_events" (
	"id" text PRIMARY KEY NOT NULL,
	"booking_id" text NOT NULL,
	"from_status" varchar(30),
	"to_status" varchar(30) NOT NULL,
	"actor" text NOT NULL,
	"note" varchar(500),
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "booking_reminders" (
	"id" text PRIMARY KEY NOT NULL,
	"booking_id" text NOT NULL,
	"type" varchar(50) NOT NULL,
	"scheduled_at" timestamp NOT NULL,
	"sent_at" timestamp,
	"status" "booking_reminder_status" DEFAULT 'scheduled' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bookings" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"service_id" text NOT NULL,
	"booking_number" varchar(50) NOT NULL,
	"user_id" text,
	"guest_name" varchar(255),
	"guest_email" varchar(255),
	"guest_phone" varchar(30),
	"status" "booking_status" DEFAULT 'pending' NOT NULL,
	"start_time" timestamp NOT NULL,
	"end_time" timestamp NOT NULL,
	"attendees" integer DEFAULT 1 NOT NULL,
	"price_cents" integer DEFAULT 0 NOT NULL,
	"currency" varchar(3) DEFAULT 'EUR' NOT NULL,
	"payment_transaction_id" text,
	"paid_at" timestamp,
	"service_snapshot" jsonb,
	"customer_note" varchar(1000),
	"admin_note" text,
	"cancellation_reason" varchar(500),
	"cancelled_at" timestamp,
	"cancelled_by" text,
	"metadata" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "bookings_booking_number_unique" UNIQUE("booking_number")
);
--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_content_revisions" ADD CONSTRAINT "cms_content_revisions_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_post_attachments" ADD CONSTRAINT "cms_post_attachments_post_id_cms_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."cms_posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_post_attachments" ADD CONSTRAINT "cms_post_attachments_uploaded_by_id_user_id_fk" FOREIGN KEY ("uploaded_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_posts" ADD CONSTRAINT "cms_posts_author_id_user_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_media" ADD CONSTRAINT "cms_media_uploaded_by_id_user_id_fk" FOREIGN KEY ("uploaded_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_menu_items" ADD CONSTRAINT "cms_menu_items_menu_id_cms_menus_id_fk" FOREIGN KEY ("menu_id") REFERENCES "public"."cms_menus"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_audit_log" ADD CONSTRAINT "cms_audit_log_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_custom_field_values" ADD CONSTRAINT "cms_custom_field_values_field_definition_id_cms_custom_field_definitions_id_fk" FOREIGN KEY ("field_definition_id") REFERENCES "public"."cms_custom_field_definitions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_form_submissions" ADD CONSTRAINT "cms_form_submissions_form_id_cms_forms_id_fk" FOREIGN KEY ("form_id") REFERENCES "public"."cms_forms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_reactions" ADD CONSTRAINT "cms_reactions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_user_preferences" ADD CONSTRAINT "cms_user_preferences_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_inviter_id_user_id_fk" FOREIGN KEY ("inviter_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_notifications" ADD CONSTRAINT "saas_notifications_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_projects" ADD CONSTRAINT "saas_projects_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_projects" ADD CONSTRAINT "saas_projects_created_by_id_user_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_webhook_deliveries" ADD CONSTRAINT "cms_webhook_deliveries_webhook_id_cms_webhooks_id_fk" FOREIGN KEY ("webhook_id") REFERENCES "public"."cms_webhooks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_push_subscriptions" ADD CONSTRAINT "saas_push_subscriptions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_payment_transactions" ADD CONSTRAINT "saas_payment_transactions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_profiles" ADD CONSTRAINT "billing_profiles_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_discount_usages" ADD CONSTRAINT "saas_discount_usages_discount_code_id_saas_discount_codes_id_fk" FOREIGN KEY ("discount_code_id") REFERENCES "public"."saas_discount_codes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_subscriptions" ADD CONSTRAINT "saas_subscriptions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_token_balances" ADD CONSTRAINT "saas_token_balances_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_token_transactions" ADD CONSTRAINT "saas_token_transactions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_support_chat_messages" ADD CONSTRAINT "saas_support_chat_messages_session_id_saas_support_chat_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."saas_support_chat_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_ticket_messages" ADD CONSTRAINT "saas_ticket_messages_ticket_id_saas_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."saas_tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_tickets" ADD CONSTRAINT "saas_tickets_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_affiliate_events" ADD CONSTRAINT "saas_affiliate_events_affiliate_id_saas_affiliates_id_fk" FOREIGN KEY ("affiliate_id") REFERENCES "public"."saas_affiliates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_referrals" ADD CONSTRAINT "saas_referrals_affiliate_id_saas_affiliates_id_fk" FOREIGN KEY ("affiliate_id") REFERENCES "public"."saas_affiliates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_author_relationships" ADD CONSTRAINT "cms_author_relationships_author_id_cms_authors_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."cms_authors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_authors" ADD CONSTRAINT "cms_authors_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_api_keys" ADD CONSTRAINT "saas_api_keys_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_api_request_logs" ADD CONSTRAINT "saas_api_request_logs_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saas_api_request_logs" ADD CONSTRAINT "saas_api_request_logs_api_key_id_saas_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."saas_api_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_overrides" ADD CONSTRAINT "booking_overrides_service_id_booking_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."booking_services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_schedules" ADD CONSTRAINT "booking_schedules_service_id_booking_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."booking_services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_events" ADD CONSTRAINT "booking_events_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_reminders" ADD CONSTRAINT "booking_reminders_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_service_id_booking_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."booking_services"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cms_content_revisions_type_id_idx" ON "cms_content_revisions" USING btree ("content_type","content_id");--> statement-breakpoint
CREATE INDEX "cms_post_attachments_post_id_idx" ON "cms_post_attachments" USING btree ("post_id");--> statement-breakpoint
CREATE INDEX "cms_post_attachments_file_type_idx" ON "cms_post_attachments" USING btree ("file_type");--> statement-breakpoint
CREATE INDEX "cms_post_attachments_deleted_at_idx" ON "cms_post_attachments" USING btree ("deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "cms_posts_type_lang_slug_uniq" ON "cms_posts" USING btree ("type","lang","slug");--> statement-breakpoint
CREATE INDEX "cms_posts_type_status_lang_idx" ON "cms_posts" USING btree ("type","status","lang");--> statement-breakpoint
CREATE INDEX "cms_posts_slug_lang_idx" ON "cms_posts" USING btree ("slug","lang");--> statement-breakpoint
CREATE INDEX "cms_posts_status_idx" ON "cms_posts" USING btree ("status");--> statement-breakpoint
CREATE INDEX "cms_posts_published_at_idx" ON "cms_posts" USING btree ("published_at");--> statement-breakpoint
CREATE INDEX "cms_posts_translation_group_idx" ON "cms_posts" USING btree ("translation_group");--> statement-breakpoint
CREATE INDEX "cms_posts_deleted_at_idx" ON "cms_posts" USING btree ("deleted_at");--> statement-breakpoint
CREATE INDEX "cms_posts_author_id_idx" ON "cms_posts" USING btree ("author_id");--> statement-breakpoint
CREATE INDEX "cms_posts_created_at_idx" ON "cms_posts" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "cms_posts_parent_id_idx" ON "cms_posts" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "cms_posts_search_vector_idx" ON "cms_posts" USING gin ("search_vector");--> statement-breakpoint
CREATE INDEX "cms_slug_redirects_lookup_idx" ON "cms_slug_redirects" USING btree ("old_slug","url_prefix");--> statement-breakpoint
CREATE UNIQUE INDEX "cms_categories_slug_lang_uniq" ON "cms_categories" USING btree ("slug","lang");--> statement-breakpoint
CREATE INDEX "cms_categories_status_order_idx" ON "cms_categories" USING btree ("status","order");--> statement-breakpoint
CREATE INDEX "cms_categories_published_at_idx" ON "cms_categories" USING btree ("published_at");--> statement-breakpoint
CREATE INDEX "cms_categories_deleted_at_idx" ON "cms_categories" USING btree ("deleted_at");--> statement-breakpoint
CREATE INDEX "cms_categories_translation_group_idx" ON "cms_categories" USING btree ("translation_group");--> statement-breakpoint
CREATE INDEX "cms_media_file_type_idx" ON "cms_media" USING btree ("file_type");--> statement-breakpoint
CREATE INDEX "cms_media_uploaded_by_id_idx" ON "cms_media" USING btree ("uploaded_by_id");--> statement-breakpoint
CREATE INDEX "cms_media_deleted_at_idx" ON "cms_media" USING btree ("deleted_at");--> statement-breakpoint
CREATE INDEX "cms_media_created_at_idx" ON "cms_media" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "cms_terms_taxonomy_slug_lang_uniq" ON "cms_terms" USING btree ("taxonomy_id","slug","lang");--> statement-breakpoint
CREATE INDEX "cms_terms_taxonomy_id_idx" ON "cms_terms" USING btree ("taxonomy_id");--> statement-breakpoint
CREATE INDEX "cms_terms_deleted_at_idx" ON "cms_terms" USING btree ("deleted_at");--> statement-breakpoint
CREATE INDEX "cms_terms_status_order_idx" ON "cms_terms" USING btree ("status","order");--> statement-breakpoint
CREATE INDEX "cms_term_rel_object_id_idx" ON "cms_term_relationships" USING btree ("object_id");--> statement-breakpoint
CREATE INDEX "cms_term_rel_term_id_idx" ON "cms_term_relationships" USING btree ("term_id");--> statement-breakpoint
CREATE INDEX "cms_term_rel_taxonomy_id_idx" ON "cms_term_relationships" USING btree ("taxonomy_id");--> statement-breakpoint
CREATE INDEX "cms_menu_items_menu_id_idx" ON "cms_menu_items" USING btree ("menu_id");--> statement-breakpoint
CREATE INDEX "cms_menu_items_parent_order_idx" ON "cms_menu_items" USING btree ("menu_id","parent_id","order");--> statement-breakpoint
CREATE UNIQUE INDEX "cms_menus_slug_uniq" ON "cms_menus" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "cms_audit_log_entity_idx" ON "cms_audit_log" USING btree ("entity_type","entity_id");--> statement-breakpoint
CREATE INDEX "cms_audit_log_user_idx" ON "cms_audit_log" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "cms_audit_log_action_idx" ON "cms_audit_log" USING btree ("action");--> statement-breakpoint
CREATE INDEX "cms_audit_log_created_at_idx" ON "cms_audit_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "cms_webhooks_active_idx" ON "cms_webhooks" USING btree ("active");--> statement-breakpoint
CREATE INDEX "cms_cfv_content_idx" ON "cms_custom_field_values" USING btree ("content_type","content_id");--> statement-breakpoint
CREATE INDEX "cms_cfv_definition_idx" ON "cms_custom_field_values" USING btree ("field_definition_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cms_cfv_unique_idx" ON "cms_custom_field_values" USING btree ("field_definition_id","content_type","content_id");--> statement-breakpoint
CREATE INDEX "cms_form_submissions_form_created_idx" ON "cms_form_submissions" USING btree ("form_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "cms_portfolio_slug_lang_uniq" ON "cms_portfolio" USING btree ("slug","lang");--> statement-breakpoint
CREATE INDEX "cms_portfolio_status_idx" ON "cms_portfolio" USING btree ("status");--> statement-breakpoint
CREATE INDEX "cms_portfolio_published_at_idx" ON "cms_portfolio" USING btree ("published_at");--> statement-breakpoint
CREATE INDEX "cms_portfolio_deleted_at_idx" ON "cms_portfolio" USING btree ("deleted_at");--> statement-breakpoint
CREATE INDEX "cms_portfolio_translation_group_idx" ON "cms_portfolio" USING btree ("translation_group");--> statement-breakpoint
CREATE UNIQUE INDEX "cms_showcase_slug_lang_uniq" ON "cms_showcase" USING btree ("slug","lang");--> statement-breakpoint
CREATE INDEX "cms_showcase_status_idx" ON "cms_showcase" USING btree ("status");--> statement-breakpoint
CREATE INDEX "cms_showcase_sort_order_idx" ON "cms_showcase" USING btree ("sort_order");--> statement-breakpoint
CREATE INDEX "cms_showcase_deleted_at_idx" ON "cms_showcase" USING btree ("deleted_at");--> statement-breakpoint
CREATE INDEX "cms_showcase_translation_group_idx" ON "cms_showcase" USING btree ("translation_group");--> statement-breakpoint
CREATE UNIQUE INDEX "cms_reactions_user_content_uniq" ON "cms_reactions" USING btree ("user_id","content_type","content_id");--> statement-breakpoint
CREATE INDEX "cms_reactions_content_idx" ON "cms_reactions" USING btree ("content_type","content_id");--> statement-breakpoint
CREATE INDEX "cms_translations_lang_to_idx" ON "cms_translations" USING btree ("lang_to");--> statement-breakpoint
CREATE INDEX "cms_translations_created_at_idx" ON "cms_translations" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "saas_notifications_user_idx" ON "saas_notifications" USING btree ("user_id","read","created_at");--> statement-breakpoint
CREATE INDEX "saas_notifications_org_idx" ON "saas_notifications" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "saas_projects_org_idx" ON "saas_projects" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "saas_projects_deleted_idx" ON "saas_projects" USING btree ("deleted_at");--> statement-breakpoint
CREATE INDEX "idx_task_queue_poll" ON "saas_task_queue" USING btree ("queue","status","run_after");--> statement-breakpoint
CREATE INDEX "idx_task_queue_stale" ON "saas_task_queue" USING btree ("status","locked_until");--> statement-breakpoint
CREATE INDEX "cms_webhook_deliveries_webhook_idx" ON "cms_webhook_deliveries" USING btree ("webhook_id","created_at");--> statement-breakpoint
CREATE INDEX "cms_webhook_deliveries_status_idx" ON "cms_webhook_deliveries" USING btree ("status");--> statement-breakpoint
CREATE INDEX "saas_push_subs_user_idx" ON "saas_push_subscriptions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "saas_subscriptions_org_idx" ON "saas_subscriptions" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "saas_subscriptions_status_org_idx" ON "saas_subscriptions" USING btree ("status","organization_id");--> statement-breakpoint
CREATE INDEX "saas_token_tx_org_idx" ON "saas_token_transactions" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_docs_slug_locale" ON "cms_docs" USING btree ("slug","locale");--> statement-breakpoint
CREATE INDEX "idx_docs_locale" ON "cms_docs" USING btree ("locale");--> statement-breakpoint
CREATE INDEX "idx_docs_section_order" ON "cms_docs" USING btree ("section","sort_order");--> statement-breakpoint
CREATE INDEX "idx_docs_parent" ON "cms_docs" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "idx_docs_status" ON "cms_docs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_docs_search_vector" ON "cms_docs" USING gin ("search_vector");--> statement-breakpoint
CREATE INDEX "idx_cms_comments_target_status" ON "cms_comments" USING btree ("target_type","target_id","status");--> statement-breakpoint
CREATE INDEX "idx_cms_comments_parent" ON "cms_comments" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "idx_cms_comments_user" ON "cms_comments" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_cms_comments_status" ON "cms_comments" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_cms_comments_deleted" ON "cms_comments" USING btree ("deleted_at");--> statement-breakpoint
CREATE INDEX "activity_events_org_created_idx" ON "activity_events" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "activity_events_actor_created_idx" ON "activity_events" USING btree ("actor_id","created_at");--> statement-breakpoint
CREATE INDEX "activity_events_target_idx" ON "activity_events" USING btree ("target_type","target_id");--> statement-breakpoint
CREATE INDEX "activity_events_action_idx" ON "activity_events" USING btree ("action");--> statement-breakpoint
CREATE INDEX "activity_events_public_created_idx" ON "activity_events" USING btree ("is_public","created_at");--> statement-breakpoint
CREATE INDEX "idx_support_chat_messages_session" ON "saas_support_chat_messages" USING btree ("session_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_support_chat_sessions_visitor" ON "saas_support_chat_sessions" USING btree ("visitor_id");--> statement-breakpoint
CREATE INDEX "idx_support_chat_sessions_user" ON "saas_support_chat_sessions" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "idx_support_chat_sessions_status" ON "saas_support_chat_sessions" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_ticket_messages_ticket" ON "saas_ticket_messages" USING btree ("ticket_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_tickets_org_status" ON "saas_tickets" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "idx_tickets_assigned" ON "saas_tickets" USING btree ("assigned_to","status");--> statement-breakpoint
CREATE INDEX "idx_tickets_created" ON "saas_tickets" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_affiliate_events" ON "saas_affiliate_events" USING btree ("affiliate_id","type","created_at");--> statement-breakpoint
CREATE INDEX "idx_referrals_affiliate" ON "saas_referrals" USING btree ("affiliate_id","status");--> statement-breakpoint
CREATE INDEX "idx_user_acquisitions_utm_source" ON "saas_user_acquisitions" USING btree ("utm_source");--> statement-breakpoint
CREATE INDEX "idx_user_acquisitions_ref_code" ON "saas_user_acquisitions" USING btree ("ref_code");--> statement-breakpoint
CREATE INDEX "cms_author_rel_object_ct_idx" ON "cms_author_relationships" USING btree ("object_id","content_type");--> statement-breakpoint
CREATE INDEX "cms_author_rel_author_idx" ON "cms_author_relationships" USING btree ("author_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cms_authors_slug_uniq" ON "cms_authors" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "cms_authors_user_id_idx" ON "cms_authors" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "saas_api_keys_org_idx" ON "saas_api_keys" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "saas_api_keys_hash_idx" ON "saas_api_keys" USING btree ("key_hash");--> statement-breakpoint
CREATE INDEX "saas_api_req_logs_org_idx" ON "saas_api_request_logs" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "saas_api_req_logs_key_idx" ON "saas_api_request_logs" USING btree ("api_key_id");--> statement-breakpoint
CREATE INDEX "idx_booking_services_org" ON "booking_services" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_booking_services_slug" ON "booking_services" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "idx_booking_services_status" ON "booking_services" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_booking_services_deleted" ON "booking_services" USING btree ("deleted_at");--> statement-breakpoint
CREATE INDEX "idx_booking_overrides_service_date" ON "booking_overrides" USING btree ("service_id","date");--> statement-breakpoint
CREATE INDEX "idx_booking_schedules_service" ON "booking_schedules" USING btree ("service_id");--> statement-breakpoint
CREATE INDEX "idx_booking_schedules_day" ON "booking_schedules" USING btree ("service_id","day_of_week");--> statement-breakpoint
CREATE INDEX "idx_booking_events_booking" ON "booking_events" USING btree ("booking_id");--> statement-breakpoint
CREATE INDEX "idx_booking_reminders_scheduled" ON "booking_reminders" USING btree ("status","scheduled_at");--> statement-breakpoint
CREATE INDEX "idx_booking_reminders_booking" ON "booking_reminders" USING btree ("booking_id");--> statement-breakpoint
CREATE INDEX "idx_bookings_org" ON "bookings" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_bookings_user" ON "bookings" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_bookings_service" ON "bookings" USING btree ("service_id");--> statement-breakpoint
CREATE INDEX "idx_bookings_status" ON "bookings" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_bookings_number" ON "bookings" USING btree ("booking_number");--> statement-breakpoint
CREATE INDEX "idx_bookings_start" ON "bookings" USING btree ("start_time");--> statement-breakpoint
CREATE INDEX "idx_bookings_service_time" ON "bookings" USING btree ("service_id","start_time","end_time");
