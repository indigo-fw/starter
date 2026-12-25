import { boolFromEnv, clientEnvSchema } from './env-schema';
import 'server-only';
import { z } from 'zod';

const serverEnvSchema = z.object({
  WS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  // Database
  DATABASE_URL: z.url(),
  // Pool tuning (consumed by src/config/infra.ts; declared here for validation)
  DB_POOL_SIZE: z.coerce.number().int().min(1).max(1000).optional(),
  DB_CONNECT_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(120_000)
    .optional(),

  // Auth
  BETTER_AUTH_SECRET: z.string().min(32),
  // Reject throwaway-provider addresses at sign-up / email change
  // (src/lib/auth-signup-guard.ts). Read raw at the call site; declared here
  // so a typo fails boot.
  AUTH_BLOCK_DISPOSABLE_EMAILS: boolFromEnv.default(true),

  // Social providers (optional)
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  DISCORD_CLIENT_ID: z.string().optional(),
  DISCORD_CLIENT_SECRET: z.string().optional(),

  // Email (SMTP)
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.string().regex(/^\d+$/).default('587'),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  FROM_EMAIL: z.email().optional(),
  // Comma-separated staff inboxes for operational alerts (webhook handler
  // failures, signature errors). Unset = alerts are logged, never mailed.
  STAFF_ALERT_EMAILS: z
    .string()
    .optional()
    .refine(
      (v) =>
        !v ||
        v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .every((s) => z.email().safeParse(s).success),
      'STAFF_ALERT_EMAILS must be a comma-separated list of email addresses'
    ),
  // Second mail provider and routing (src/core/lib/email/router.ts). Read raw at
  // each send; declared here so a typo fails boot.
  EMAIL_BREVO_FALLBACK_ENABLED: boolFromEnv.default(false),
  EMAIL_TRANSACTIONAL_PRIMARY: z.enum(['smtp', 'brevo']).default('smtp'),
  EMAIL_BULK_SPILL_TO_SMTP: boolFromEnv.default(false),
  EMAIL_MAX_PER_MIN: z.coerce.number().int().positive().optional(),
  SMTP_FALLBACK_COOLDOWN_SECONDS: z.coerce.number().int().positive().optional(),
  BREVO_FALLBACK_COOLDOWN_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .optional(),
  BREVO_LOW_CREDIT_THRESHOLD: z.coerce.number().int().min(0).default(1000),
  // The sender must be verified in Brevo.
  BREVO_FROM_EMAIL: z.email().optional(),
  BREVO_FROM_NAME: z.string().optional(),

  // Slack incoming webhooks for the team (src/core/lib/slack). Unset = no messages.
  SLACK_SALES_WEBHOOK_URL: z.url().optional(),
  SLACK_SUPPORT_WEBHOOK_URL: z.url().optional(),

  // Staff support inbox used when Settings → Company has none (read raw in
  // src/config/deps/support-deps.ts); declared here so a typo fails boot.
  SUPPORT_EMAIL: z.email().optional(),

  // Redis
  REDIS_URL: z.url().optional(),
  REDIS_PASSWORD: z.string().optional(),

  // DeepL Translation (optional)
  DEEPL_API_KEY: z.string().optional(),
  DEEPL_API_FREE: boolFromEnv.default(true),

  // Storage
  STORAGE_BACKEND: z.enum(['s3', 'filesystem']).default('filesystem'),

  // Private files (chat pictures, clips, voice notes). S3 uses the same bucket settings.
  PRIVATE_STORAGE_BACKEND: z.enum(['s3', 'filesystem', '']).optional(),
  // Folder in a shared bucket and the permission of public objects.
  S3_PREFIX: z.string().optional(),
  S3_OBJECT_ACL: z.enum(['public-read', '']).optional(),

  // Storage (S3-compatible) — required only when STORAGE_BACKEND=s3
  S3_ENDPOINT: z.url().optional().or(z.literal('')),
  S3_REGION: z.string().optional(),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),

  // Application
  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development'),

  // Stripe (optional — billing disabled without STRIPE_SECRET_KEY)
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),

  // Stripe price IDs (optional — required per-plan when Stripe billing is enabled)
  STRIPE_PRICE_STARTER_MONTHLY: z.string().optional(),
  STRIPE_PRICE_STARTER_YEARLY: z.string().optional(),
  STRIPE_PRICE_PRO_MONTHLY: z.string().optional(),
  STRIPE_PRICE_PRO_YEARLY: z.string().optional(),
  STRIPE_PRICE_ENTERPRISE_MONTHLY: z.string().optional(),
  STRIPE_PRICE_ENTERPRISE_YEARLY: z.string().optional(),

  // NOWPayments (optional — crypto payments disabled without API key)
  NOWPAYMENTS_API_KEY: z.string().optional(),
  NOWPAYMENTS_IPN_SECRET: z.string().optional(),
  NOWPAYMENTS_TEST_API_KEY: z.string().optional(),
  NOWPAYMENTS_TEST_IPN_SECRET: z.string().optional(),

  // Payment mode (core-payments/lib/payment-mode.ts). Test and no renewals unless set.
  PAYMENTS_MODE: z.enum(['test', 'live', '']).optional(),
  IS_PRIMARY_BILLER: z.enum(['true', 'false', '']).optional(),

  // AI Assist (optional — editor AI features disabled without API key)
  AI_API_KEY: z.string().optional(),
  AI_API_URL: z.url().optional(),
  AI_MODEL: z.string().optional(),

  // Encryption key for DB-stored secrets (provider API keys). 64-char hex = 32 bytes.
  ENCRYPTION_KEY: z.string().length(64).optional(),

  // Set to 'true' to use mock AI adapters (random text, placeholder images/videos)
  MOCK_AI: boolFromEnv.default(false),

  // ElevenLabs (optional — voice calls disabled without API key)
  ELEVENLABS_API_KEY: z.string().optional(),
  ELEVENLABS_DEFAULT_VOICE_ID: z.string().optional(),

  // Email list / newsletter integration (optional)
  EMAIL_LIST_PROVIDER: z.enum(['mailchimp', 'brevo']).optional(),
  MAILCHIMP_API_KEY: z.string().optional(),
  MAILCHIMP_LIST_ID: z.string().optional(),
  BREVO_API_KEY: z.string().optional(),
  BREVO_LIST_ID: z.string().optional(),

  // Server role
  SERVER_ROLE: z
    .enum(['all', 'frontend', 'api', 'worker', 'generation'])
    .default('all'),
  PORT: z.string().regex(/^\d+$/).default('3000'),

  // WebSocket
  WS_ENABLED: boolFromEnv.default(true),
  WS_MAX_PAYLOAD_BYTES: z.coerce.number().int().positive().default(1_048_576),
  WS_PERMESSAGE_DEFLATE: boolFromEnv.default(false),

  // Ops knobs — read raw from process.env at their call sites (logger and
  // route handlers also run where this server-only module can't load).
  // Declared here so typos and bad values fail boot instead of silently
  // falling back to defaults.
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).optional(),
  MEMORY_MAX_RSS_MB: z.coerce.number().int().min(0).optional(),
  BULLMQ_PREFIX: z.string().default('bull'),
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(1).default(1),
  AUDIT_LOG_RETENTION_DAYS: z.coerce.number().int().min(0).optional(),

  // Missing-media fallback (src/app/api/uploads/[...path]/route.ts)
  MEDIA_FALLBACK_URL: z.url().optional(),
  MEDIA_FALLBACK_STORE: boolFromEnv.default(false),
  // Longest-side cap applied to uploaded originals (src/core/lib/media/
  // normalize-image.ts); 0 disables the resize, orientation/metadata
  // normalisation always runs.
  UPLOAD_MAX_IMAGE_PX: z.coerce.number().int().min(0).default(2560),

  // Web Push (VAPID) — push notifications disabled without keys
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().optional(), // mailto: or https:// URL

  // Sentry (optional — error tracking disabled without DSN)
  SENTRY_DSN: z.url().optional(),
  SENTRY_ORG: z.string().optional(),
  SENTRY_PROJECT: z.string().optional(),

  // Search-indexing posture — read by app/robots.ts + canonical helper.
  // 'production' = surgical disallows (sane default for any deploy);
  // 'demo'       = selective: index /docs + marketing, block app surfaces + reset-volatile content;
  // 'preview'    = blanket Disallow: / (preview/staging deploys).
  INDIGO_ROBOTS_PROFILE: z
    .enum(['production', 'demo', 'preview'])
    .default('production'),
  // When set, overrides NEXT_PUBLIC_APP_URL for `<link rel="canonical">`.
  // Flip on demo to point at apex once marketing launches.
  INDIGO_CANONICAL_HOST: z.url().optional(),
  // When true, emails are logged to console and NOT delivered.
  // Set EMAIL_DRY_RUN=1 on the demo VPS to prevent spam to signup addresses.
  // Also auto-enabled when INDIGO_ROBOTS_PROFILE=demo.
  EMAIL_DRY_RUN: boolFromEnv.optional(),
});

const S3_REQUIRED = [
  'S3_ENDPOINT',
  'S3_REGION',
  'S3_BUCKET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
] as const;

const EMAIL_LIST_REQUIRED = {
  mailchimp: ['MAILCHIMP_API_KEY', 'MAILCHIMP_LIST_ID'],
  brevo: ['BREVO_API_KEY', 'BREVO_LIST_ID'],
} as const;

/**
 * Cross-field rules. Each selector's dependent keys are optional in the flat
 * schema, so without these a misconfigured deploy boots fine and only fails at
 * first use (S3 upload, first newsletter sync, first queued job) — in
 * production, hours after the deploy looked green. Exported for tests.
 */
export const envSchema = serverEnvSchema
  .merge(clientEnvSchema)
  .superRefine((data, ctx) => {
    const missing = (key: string, reason: string) =>
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: `${key} must be set when ${reason}`,
      });

    if (
      data.STORAGE_BACKEND === 's3' ||
      data.PRIVATE_STORAGE_BACKEND === 's3'
    ) {
      for (const key of S3_REQUIRED) {
        if (!data[key])
          missing(
            key,
            data.STORAGE_BACKEND === 's3'
              ? 'STORAGE_BACKEND=s3'
              : 'PRIVATE_STORAGE_BACKEND=s3'
          );
      }
    }

    if (data.MEDIA_FALLBACK_STORE && !data.MEDIA_FALLBACK_URL) {
      missing(
        'MEDIA_FALLBACK_URL',
        'MEDIA_FALLBACK_STORE=true (nothing to mirror from otherwise)'
      );
    }

    if (data.EMAIL_LIST_PROVIDER) {
      for (const key of EMAIL_LIST_REQUIRED[data.EMAIL_LIST_PROVIDER]) {
        if (!data[key])
          missing(key, `EMAIL_LIST_PROVIDER=${data.EMAIL_LIST_PROVIDER}`);
      }
    }

    if (data.EMAIL_BREVO_FALLBACK_ENABLED) {
      for (const key of ['BREVO_API_KEY', 'BREVO_FROM_EMAIL'] as const) {
        if (!data[key]) missing(key, 'EMAIL_BREVO_FALLBACK_ENABLED=true');
      }
    }

    // Worker processes need Redis for their selected BullMQ jobs and shared infrastructure.
    if (
      (data.SERVER_ROLE === 'worker' || data.SERVER_ROLE === 'generation') &&
      !data.REDIS_URL
    ) {
      missing(
        'REDIS_URL',
        `SERVER_ROLE=${data.SERVER_ROLE} (BullMQ needs Redis)`
      );
    }
  });

// Validate and export
const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  console.error('Invalid environment variables:');
  console.error(parsedEnv.error.format());
  throw new Error('Invalid environment variables');
}

export const env = parsedEnv.data;

export type Env = z.infer<typeof envSchema>;
