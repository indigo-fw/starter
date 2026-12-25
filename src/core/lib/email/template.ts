/**
 * Email template engine — file-based templates with placeholder replacement.
 *
 * No DB dependency. Branding is passed as a parameter from the DI layer.
 */
import { createLogger } from '../infra/logger';
import fs from 'node:fs';
import path from 'node:path';

import { getScopedKey } from '@/core/lib/infra/scope';
import { DEFAULT_LOCALE } from '@/lib/constants';

const logger = createLogger('Email');
const isDev = process.env.NODE_ENV === 'development';

function validateTemplateKey(template: string, locale: string) {
  // Both values must remain single path segments, even on a fallback or cache hit.
  if (
    typeof template !== 'string' ||
    typeof locale !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(template) ||
    !/^[a-zA-Z]{2,8}(?:[-_][a-zA-Z0-9]{1,8}){0,7}$/.test(locale)
  ) {
    throw new Error('Invalid email template or locale');
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EmailBranding {
  siteName: string;
  siteUrl: string;
  contactEmail: string;
  logoUrl: string;
  brandColor: string;
}

export interface ParsedTemplate {
  subject: string;
  preheader: string;
  body: string;
}

// ---------------------------------------------------------------------------
// HTML escaping
// ---------------------------------------------------------------------------

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---------------------------------------------------------------------------
// Placeholder replacement
// ---------------------------------------------------------------------------

/**
 * Replace template placeholders.
 * - `{{{key}}}` — raw (unescaped), like Handlebars
 * - `{{key}}` or `{{key|fallback}}` — escaped (when escape=true)
 */
export function replacePlaceholders(
  text: string,
  vars: Record<string, string>,
  escape = true
): string {
  // Match once. Substituted content can itself contain literal braces.
  return text.replace(
    /\{\{\{(\w+)\}\}\}|\{\{(\w+)(?:\|([^}]*))?\}\}/g,
    (match, raw: string | undefined, key: string, fallback?: string) => {
      if (raw) return Object.hasOwn(vars, raw) ? (vars[raw] ?? match) : match;
      const value = Object.hasOwn(vars, key) ? vars[key] : undefined;
      if (value !== undefined && value !== '')
        return escape ? escapeHtml(value) : value;
      if (fallback === undefined) return match;
      const resolved = Object.hasOwn(vars, fallback)
        ? vars[fallback] || fallback
        : fallback;
      return escape ? escapeHtml(resolved) : resolved;
    }
  );
}

// ---------------------------------------------------------------------------
// Template file loader (with locale fallback + caching)
// ---------------------------------------------------------------------------

const COMMENT_RE = /^<!--\s*(subject|preheader):\s*(.*?)\s*-->\n?/gm;
const _templateCache = new Map<string, ParsedTemplate>();

/**
 * Load and parse an email template file.
 * Extracts `<!-- subject: ... -->` and `<!-- preheader: ... -->` HTML comments.
 */
export function loadTemplateFile(
  template: string,
  locale = DEFAULT_LOCALE,
  templatesDir?: string
): ParsedTemplate {
  validateTemplateKey(template, locale);
  const cacheKey = getScopedKey(
    JSON.stringify([path.resolve(templatesDir ?? 'emails'), locale, template])
  );
  if (!isDev) {
    const cached = _templateCache.get(cacheKey);
    if (cached) return cached;
  }

  const emailsDir = templatesDir ?? path.join(process.cwd(), 'emails');
  const templatePath = path.join(emailsDir, locale, `${template}.html`);

  let raw: string;
  if (locale !== DEFAULT_LOCALE && !fs.existsSync(templatePath)) {
    const fallbackPath = path.join(
      emailsDir,
      DEFAULT_LOCALE,
      `${template}.html`
    );
    raw = fs.readFileSync(fallbackPath, 'utf-8');
  } else {
    raw = fs.readFileSync(templatePath, 'utf-8');
  }

  let subject = '';
  let preheader = '';
  const body = raw.replace(COMMENT_RE, (_match, key: string, value: string) => {
    if (key === 'subject') subject = value;
    if (key === 'preheader') preheader = value;
    return '';
  });

  if (!subject) {
    logger.warn(`Template "${template}" missing <!-- subject: ... --> comment`);
  }

  const parsed: ParsedTemplate = { subject, preheader, body };
  _templateCache.set(cacheKey, parsed);
  return parsed;
}

// ---------------------------------------------------------------------------
// Layout application
// ---------------------------------------------------------------------------

const layouts = new Map<string, string>();

function loadLayout(templatesDir?: string): string {
  const layoutPath =
    templatesDir === undefined
      ? path.join(process.cwd(), 'emails', 'layout.html')
      : path.resolve(templatesDir, 'layout.html');
  const key = getScopedKey(layoutPath);
  const cached = layouts.get(key);
  if (!isDev && cached !== undefined) return cached;
  const html = fs.readFileSync(layoutPath, 'utf8');
  if (!isDev) layouts.set(key, html);
  return html;
}

/**
 * Apply the layout wrapper to email body content.
 * Extra layout vars (e.g. {{YEAR}}, {{UNSUBSCRIBE_URL}}) are escaped and resolved only in the original layout.
 */
export function applyLayout(
  content: string,
  branding: EmailBranding,
  preheader: string,
  templatesDir?: string,
  extraLayoutVars?: Record<string, string>
): string {
  const preheaderBlock = preheader
    ? `<span style="display:none;font-size:0;line-height:0;max-height:0;max-width:0;mso-hide:all;overflow:hidden">${escapeHtml(preheader)}&#8199;&#65279;&#847; &#8199;&#65279;&#847; &#8199;&#65279;&#847;</span>`
    : '';

  const name = escapeHtml(branding.siteName);
  const siteUrl = escapeHtml(branding.siteUrl);
  const color = escapeHtml(branding.brandColor);
  const headerBlock = branding.logoUrl
    ? `<a href="${siteUrl}" target="_blank" style="color:${color}; text-decoration:none; display:block"><img src="${escapeHtml(branding.logoUrl)}" alt="${name}" height="40" style="border:0; display:block; margin:0 auto; max-width:100%"></a>`
    : `<a href="${siteUrl}" target="_blank" style="color:${color}; text-decoration:none; font-size:20px; font-weight:700">${name}</a>`;

  // Never interpret rendered content, subject data or branding as another layout slot.
  const slots: Record<string, string> = {
    SITE_NAME: name,
    SITE_URL: siteUrl,
    CONTACT_EMAIL: escapeHtml(branding.contactEmail),
    BRAND_COLOR: color,
    HEADER_BLOCK: headerBlock,
    CONTENT: content,
    PREHEADER_BLOCK: preheaderBlock,
  };
  return loadLayout(templatesDir).replace(
    /\{\{([\w.-]+)\}\}/g,
    (token, key: string) => {
      if (Object.hasOwn(slots, key)) return slots[key];
      if (extraLayoutVars && Object.hasOwn(extraLayoutVars, key))
        return escapeHtml(extraLayoutVars[key]);
      return token;
    }
  );
}

// ---------------------------------------------------------------------------
// Full render
// ---------------------------------------------------------------------------

/**
 * Render a template with branding + data to final { subject, html }.
 * Optionally checks a DB override via `getTemplateOverride` callback.
 */
export async function renderTemplate(
  template: string,
  data: Record<string, string>,
  locale: string,
  branding: EmailBranding,
  options?: {
    templatesDir?: string;
    getTemplateOverride?: (
      template: string,
      locale: string
    ) => Promise<{ subject: string; html: string } | null>;
    extraLayoutVars?: Record<string, string>;
  }
): Promise<{ subject: string; html: string }> {
  validateTemplateKey(template, locale);
  const vars: Record<string, string> = {
    siteName: branding.siteName,
    siteUrl: branding.siteUrl,
    contactEmail: branding.contactEmail,
    brandColor: branding.brandColor,
    ...data,
  };

  // 1. Check for DB override
  if (options?.getTemplateOverride) {
    try {
      const override = await options.getTemplateOverride(template, locale);
      if (override) {
        const content = replacePlaceholders(override.html, vars);
        const subject = replacePlaceholders(override.subject, vars, false);
        const html = applyLayout(
          content,
          branding,
          '',
          options?.templatesDir,
          options?.extraLayoutVars
        );
        return { subject, html };
      }
    } catch {
      // DB not available — fall through to file
    }
  }

  // 2. Fall back to file-based template
  const parsed = loadTemplateFile(template, locale, options?.templatesDir);
  const content = replacePlaceholders(parsed.body, vars);
  const subject = replacePlaceholders(parsed.subject, vars, false);
  const preheader = parsed.preheader
    ? replacePlaceholders(parsed.preheader, vars, false)
    : '';
  const html = applyLayout(
    content,
    branding,
    preheader,
    options?.templatesDir,
    options?.extraLayoutVars
  );

  return { subject, html };
}
