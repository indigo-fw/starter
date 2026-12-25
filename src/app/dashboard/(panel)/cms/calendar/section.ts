import { CONTENT_TYPES } from '@/config/cms';

/**
 * Admin section of a calendar event: posts carry their post type, other content its type id.
 * Null for content whose type this project no longer declares.
 */
export function calendarSection(
  contentType: string,
  postType?: number | null
): string | null {
  const type = CONTENT_TYPES.find((entry) =>
    postType == null ? entry.id === contentType : entry.postType === postType
  );
  return type?.adminSlug ?? null;
}
