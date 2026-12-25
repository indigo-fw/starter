import { type SQLWrapper, sql } from 'drizzle-orm';

// Access can end locally before the processor confirms a cancellation. A fence
// alone is not an erasure request. Never identify a shared team as personal.
export function personalErasureRequestedAt(organizationId: SQLWrapper) {
  return sql<Date | null>`(
 SELECT f.blocked_at FROM member m JOIN cms_user_write_fences f ON f.user_id=m.user_id
 WHERE m.organization_id=${organizationId} AND m.role='owner'
 AND f.blocked_at IS NOT NULL AND f.erasure_mode IN ('full','pseudonymize')
 AND NOT EXISTS (SELECT 1 FROM member other WHERE other.organization_id=m.organization_id AND other.id<>m.id)
)`;
}
