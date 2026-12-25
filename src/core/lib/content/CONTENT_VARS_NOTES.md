# Content variable database resolution

The bounded options read selects built-in keys with Drizzle's IN predicate and custom var.* keys with LIKE. Interpolating a JavaScript array into PostgreSQL ANY produced a tuple instead of an array, so the existing database-unavailable fallback silently discarded every saved option.

Native PostgreSQL regression coverage verifies saved site/company/contact/social and custom values, ignores non-string options, preserves unknown placeholders and defaults, and exercises preload plus invalidation. The query still has its 200-row limit; the scoped cache retains its existing TTL, bound and invalidation behavior, with a memory telemetry counter. No schema or stored content changes are required.
