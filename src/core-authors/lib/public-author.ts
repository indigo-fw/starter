import { cmsAuthors } from '../schema/authors';
import { eq } from 'drizzle-orm';

import type { DbClient } from '@/server/db';

export function isPublicAuthorSlug(slug: string): boolean {
  return (
    slug.length > 0 &&
    slug.length <= 255 &&
    slug !== '.' &&
    slug !== '..' &&
    !/[\/\\%?#\s\p{Cc}\p{Cs}]/u.test(slug)
  );
}

export function publicAuthorPath(slug: string): string {
  return '/author/' + encodeURIComponent(slug);
}

export async function readPublicAuthor(db: DbClient, slug: string) {
  if (!isPublicAuthorSlug(slug)) return null;
  const [author] = await db
    .select({
      id: cmsAuthors.id,
      name: cmsAuthors.name,
      slug: cmsAuthors.slug,
      bio: cmsAuthors.bio,
      avatar: cmsAuthors.avatar,
      socialUrls: cmsAuthors.socialUrls,
      createdAt: cmsAuthors.createdAt,
      updatedAt: cmsAuthors.updatedAt,
    })
    .from(cmsAuthors)
    .where(eq(cmsAuthors.slug, slug))
    .limit(1);
  return author ?? null;
}

function safeWebUrl(value: unknown) {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    if (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username &&
      !url.password
    )
      return url.href;
  } catch {
    return undefined;
  }
}

export function publicAuthorLinks(raw: string | null) {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const fields = Object.fromEntries(Object.entries(parsed));
  const handle =
    typeof fields.twitter === 'string' ? fields.twitter.replace(/^@/, '') : '';
  return [
    { label: 'Website', url: safeWebUrl(fields.website) },
    {
      label: 'X',
      url: /^[a-zA-Z0-9_]{1,15}$/.test(handle)
        ? 'https://x.com/' + handle
        : safeWebUrl(fields.twitter),
    },
    { label: 'GitHub', url: safeWebUrl(fields.github) },
    { label: 'LinkedIn', url: safeWebUrl(fields.linkedin) },
  ].flatMap(({ label, url }) => (url ? [{ label, url }] : []));
}

export function publicAuthorAvatar(raw: string | null) {
  if (!raw) return undefined;
  return /^\/(?!\/)[^\\\s]*$/.test(raw) ? raw : safeWebUrl(raw);
}
