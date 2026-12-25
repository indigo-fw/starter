/**
 * Content variable resolution — replaces %VAR% placeholders in CMS content
 * with values from the options registry (dashboard-editable) at render time.
 *
 * Syntax: %COMPANY_NAME%, %SITE_NAME%, etc.
 * Distinct from shortcodes which use brackets: [callout type="info"]
 *
 * Variables are stored as-is in the DB and resolved on every render.
 * Changing company info in Dashboard > Settings takes effect immediately.
 *
 * Variable sources:
 *   - %SITE_NAME%, %SITE_URL%: registered site, otherwise site.* options or env
 *   - %COMPANY_*%, %CONTACT_EMAIL%: from company.* options
 *
 * SERVER-ONLY. Pulls in DB + Redis pub/sub (ioredis). Client components must
 * receive pre-resolved content (call `resolveContentVars()` in the parent
 * server component before passing to a `'use client'` boundary). The
 * `'server-only'` import guards against accidental client-bundle inclusion —
 * webpack's react-server condition makes it a no-op in server bundles.
 */
import { cmsCacheChannel } from './cms-cache-channel';
import { inArray, like, or } from 'drizzle-orm';
import 'server-only';

import { clientEnv, siteDefaults } from '@/config/site';
import { registerMemoryStat } from '@/core/lib/infra/memory-stats';
import { getScope } from '@/core/lib/infra/scope';
import { currentSite } from '@/core/lib/site/registry';
import { LOCALES } from '@/lib/constants';
import { db } from '@/server/db';
import { cmsOptions } from '@/server/db/schema/cms';

// ─── Cached Options Fetch ───────────────────────────────────────────────────

const CACHE_TTL = 60 * 60 * 1000; // 1 hour — invalidated on save via invalidateContentVarsCache()

// Keep preloaded values available to synchronous renders during a Redis outage.
function lifetime() {
  return sync.writable() ? CACHE_TTL : 5000;
}
const CACHE_MAX = 200; // Max number of scoped caches (evict oldest when exceeded)
const _cacheMap = new Map<
  string,
  { vars: Record<string, string>; ts: number }
>();

registerMemoryStat('contentVarsScopes', () => _cacheMap.size);

function _getCache() {
  const key = getScope() ?? '__default__';
  return _cacheMap.get(key) ?? null;
}

function _setCache(vars: Record<string, string>) {
  const key = getScope() ?? '__default__';
  // LRU eviction
  if (_cacheMap.size >= CACHE_MAX) {
    const oldest = _cacheMap.keys().next().value;
    if (oldest !== undefined) _cacheMap.delete(oldest);
  }
  _cacheMap.set(key, { vars, ts: Date.now() });
}

let revision = 0;
function _clearCache() {
  // Options are shared within a deployment. Redis callbacks have no request scope.
  _cacheMap.clear();
  revision++;
}

/** Built-in option keys that map to content variables. */
const OPTION_KEYS = [
  'site.name',
  'site.url',
  'company.name',
  'company.address',
  'company.id',
  'company.jurisdiction',
  'company.contact_email',
  'company.vat',
  'company.phone',
  'company.country',
  'company.support_email',
  'company.privacy_email',
  'site.social.twitter',
  'site.social.github',
  'site.social.facebook',
  'site.social.instagram',
  'site.social.linkedin',
  'site.social.youtube',
  'site.social.tiktok',
  'site.social.discord',
  'site.social.mastodon',
  'site.social.pinterest',
] as const;

async function fetchVarsFromDb(): Promise<Record<string, string> | undefined> {
  try {
    const rows = await db
      .select({ key: cmsOptions.key, value: cmsOptions.value })
      .from(cmsOptions)
      .where(
        // Fetch built-in option keys + any custom variable keys (var.*)
        or(
          inArray(cmsOptions.key, [...OPTION_KEYS]),
          like(cmsOptions.key, 'var.%')
        )
      )
      .limit(200);

    const opts: Record<string, string> = {};
    for (const row of rows) {
      if (typeof row.value === 'string') opts[row.key] = row.value;
    }
    return opts;
  } catch {
    // Render defaults for this call only. A failed read is not a saved site configuration.
    return undefined;
  }
}

function buildVarMap(opts: Record<string, string>): Record<string, string> {
  const vars: Record<string, string> = {
    // Site
    SITE_NAME: opts['site.name'] || clientEnv.siteName,
    SITE_URL: opts['site.url'] || clientEnv.appUrl,
    // Company
    COMPANY_NAME: opts['company.name'] || siteDefaults.companyName,
    COMPANY_ADDRESS: opts['company.address'] || siteDefaults.companyAddress,
    COMPANY_ID: opts['company.id'] || siteDefaults.companyId,
    COMPANY_JURISDICTION:
      opts['company.jurisdiction'] || siteDefaults.companyJurisdiction,
    CONTACT_EMAIL: opts['company.contact_email'] || siteDefaults.contactEmail,
    COMPANY_VAT: opts['company.vat'] || siteDefaults.companyVat,
    COMPANY_PHONE: opts['company.phone'] || siteDefaults.companyPhone,
    COMPANY_COUNTRY: opts['company.country'] || siteDefaults.companyCountry,
    SUPPORT_EMAIL:
      opts['company.support_email'] ||
      siteDefaults.supportEmail ||
      opts['company.contact_email'] ||
      siteDefaults.contactEmail,
    PRIVACY_EMAIL:
      opts['company.privacy_email'] ||
      opts['company.contact_email'] ||
      siteDefaults.contactEmail,
    // Social
    SOCIAL_TWITTER: opts['site.social.twitter'] || '',
    SOCIAL_GITHUB: opts['site.social.github'] || '',
    SOCIAL_FACEBOOK: opts['site.social.facebook'] || '',
    SOCIAL_INSTAGRAM: opts['site.social.instagram'] || '',
    SOCIAL_LINKEDIN: opts['site.social.linkedin'] || '',
    SOCIAL_YOUTUBE: opts['site.social.youtube'] || '',
    SOCIAL_TIKTOK: opts['site.social.tiktok'] || '',
    SOCIAL_DISCORD: opts['site.social.discord'] || '',
    SOCIAL_MASTODON: opts['site.social.mastodon'] || '',
    SOCIAL_PINTEREST: opts['site.social.pinterest'] || '',
    // Auto-generated
    CURRENT_YEAR: new Date().getFullYear().toString(),
    CURRENT_DATE: formatCurrentDate('en-US'),
    // Derived from config, so copy that cites them can never drift
    LOCALE_COUNT: String(LOCALES.length),
  };

  // Custom variables: var.MY_THING → %MY_THING%
  for (const [key, value] of Object.entries(opts)) {
    if (key.startsWith('var.')) {
      vars[key.slice(4).toUpperCase()] = value;
    }
  }

  return vars;
}

/**
 * Get the current variable map (cached, async).
 * Fetches from DB on first call and after TTL expiry.
 */
async function getVarsAsync(): Promise<Record<string, string>> {
  void initContentVarsSync();
  const now = Date.now();
  const cached = _getCache();
  if (cached && now - cached.ts < lifetime()) return cached.vars;

  for (let attempt = 0; attempt < 2; attempt++) {
    const before = revision;
    const opts = await fetchVarsFromDb();
    const vars = buildVarMap(opts ?? {});
    if (before !== revision) continue;
    if (opts) _setCache(vars);
    return vars;
  }
  return buildVarMap({});
}

/**
 * Get the variable map synchronously (uses last cached value or static fallbacks).
 * Used by synchronous render paths (ShortcodeRenderer, etc.).
 */
function getVarsSync(): Record<string, string> {
  const cached = _getCache();
  if (cached && Date.now() - cached.ts < lifetime()) return cached.vars;
  // No cache yet — return static fallbacks, async fetch will populate cache
  return buildVarMap({});
}

const sync = cmsCacheChannel('content-vars:invalidate', _clearCache);
export const invalidateContentVarsCache = sync.broadcast;
export const initContentVarsSync = sync.start;

// ─── Variable Definitions (for editor toolbar) ─────────────────────────────

/** Variable definition for UI display (editor toolbar, documentation). */
export interface ContentVarDef {
  key: string;
  label: string;
  value: string;
}

/** Built-in variable definitions with human-readable labels. */
const BUILTIN_VAR_LABELS: Record<string, string> = {
  SITE_NAME: 'Site Name',
  SITE_URL: 'Site URL',
  COMPANY_NAME: 'Company Name',
  COMPANY_ADDRESS: 'Company Address',
  COMPANY_ID: 'Company ID',
  COMPANY_JURISDICTION: 'Jurisdiction',
  CONTACT_EMAIL: 'Contact Email',
  COMPANY_VAT: 'VAT Number',
  COMPANY_PHONE: 'Phone',
  COMPANY_COUNTRY: 'Country',
  SUPPORT_EMAIL: 'Support Email',
  PRIVACY_EMAIL: 'Privacy Email',
  SOCIAL_TWITTER: 'Twitter/X',
  SOCIAL_GITHUB: 'GitHub',
  SOCIAL_FACEBOOK: 'Facebook',
  SOCIAL_INSTAGRAM: 'Instagram',
  SOCIAL_LINKEDIN: 'LinkedIn',
  SOCIAL_YOUTUBE: 'YouTube',
  SOCIAL_TIKTOK: 'TikTok',
  SOCIAL_DISCORD: 'Discord',
  SOCIAL_MASTODON: 'Mastodon',
  SOCIAL_PINTEREST: 'Pinterest',
  CURRENT_YEAR: 'Current Year',
  CURRENT_DATE: 'Current Date',
  LOCALE_COUNT: 'Locale Count',
};

/**
 * List of all available content variables with labels and current values.
 * Includes built-in variables and any custom variables (var.* options).
 */
export function getContentVarDefs(): ContentVarDef[] {
  const vars = forLocale(getVarsSync(), undefined);
  const defs: ContentVarDef[] = [];

  for (const [key, value] of Object.entries(vars)) {
    if (!value && !BUILTIN_VAR_LABELS[key]) continue; // skip empty custom vars
    defs.push({
      key,
      label: BUILTIN_VAR_LABELS[key] ?? key, // custom vars use their key as label
      value,
    });
  }

  return defs;
}

// ─── Resolution Functions ───────────────────────────────────────────────────

/** Today's date as content shows it ("25. Oktober 2026" in German). */
function formatCurrentDate(locale: string): string {
  return new Date().toLocaleDateString(locale, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

/** The variable map with locale-dependent values formatted for `locale`. */
function forLocale(
  vars: Record<string, string>,
  locale: string | undefined
): Record<string, string> {
  const site = currentSite();
  return {
    ...vars,
    CURRENT_DATE: formatCurrentDate(locale ?? 'en-US'),
    CURRENT_YEAR: String(new Date().getFullYear()),
    ...(site ? { SITE_NAME: site.name, SITE_URL: site.origin } : {}),
  };
}

/**
 * Replace %VAR% placeholders in a string (synchronous).
 * Uses cached values. Call preloadContentVars() at server startup to warm cache.
 */
export function resolveContentVars(text: string, locale?: string): string {
  if (!text.includes('%')) return text;
  const vars = forLocale(getVarsSync(), locale);
  return text.replace(/%(\w+)%/g, (match, key) =>
    Object.hasOwn(vars, key) ? (vars[key] ?? match) : match
  );
}

/**
 * Replace %VAR% placeholders in a string (async — fetches from DB if cache expired).
 * Use in async contexts (tRPC procedures, server components) for guaranteed fresh values.
 */
export async function resolveContentVarsAsync(
  text: string,
  locale?: string
): Promise<string> {
  if (!text.includes('%')) return text;
  const vars = forLocale(await getVarsAsync(), locale);
  return text.replace(/%(\w+)%/g, (match, key) =>
    Object.hasOwn(vars, key) ? (vars[key] ?? match) : match
  );
}

/**
 * Resolve %VAR% placeholders in all string fields of an object (shallow).
 * Returns a new object with resolved values. Non-string fields pass through.
 */
export function resolveRecordVars<T extends Record<string, unknown>>(
  record: T
): T {
  let hasVars = false;
  for (const val of Object.values(record)) {
    if (typeof val === 'string' && val.includes('%')) {
      hasVars = true;
      break;
    }
  }
  if (!hasVars) return record;

  const resolved = { ...record };
  for (const [key, val] of Object.entries(resolved)) {
    if (typeof val === 'string') {
      (resolved as Record<string, unknown>)[key] = resolveContentVars(val);
    }
  }
  return resolved;
}

/** Resolve one authored record against one current set of variables, even on a cold SSR bundle. */
export async function resolveRecordVarsAsync<T extends Record<string, unknown>>(
  record: T,
  locale?: string
): Promise<T> {
  if (
    !Object.values(record).some((v) => typeof v === 'string' && v.includes('%'))
  )
    return record;
  const vars = forLocale(await getVarsAsync(), locale);
  const resolved = { ...record };
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string')
      (resolved as Record<string, unknown>)[key] = value.replace(
        /%(\w+)%/g,
        (match, key) =>
          Object.hasOwn(vars, key) ? (vars[key] ?? match) : match
      );
  }
  return resolved;
}

/**
 * Preload the content variables cache from DB.
 * Call once at server startup so synchronous resolveContentVars() has data.
 */
export async function preloadContentVars(): Promise<void> {
  await getVarsAsync();
}
