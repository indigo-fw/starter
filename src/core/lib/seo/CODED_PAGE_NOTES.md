# Coded-page language availability

`getPageCmsLocales(slug)` reads only published, indexable, non-deleted page
overrides at that exact coded-route slug. This is distinct from translation-group
sibling discovery for arbitrary CMS pages or blog posts. The empty slug identifies
the homepage. The query selects only language codes, orders them and has a
100-row safety limit; projects must intersect the result with their supported
locales. A failed read returns an empty set, and a later request may retry.

The reader uses request-local React deduplication, with no process-wide
availability cache. Publishing, withdrawing, deleting or changing noindex on a
translation must not require an application restart to change its eligibility.

`buildAlternates(path, locales)` accepts an explicit availability set. Duplicate
locales do not create a multilingual page, and x-default is emitted only when the
configured default locale is actually in that set. Existing callers passing every
supported locale retain their behavior. Canonical configuration and scope
resolution remain caller-owned.

Callers must omit alternatives if the current representation is unavailable or
noindex. This reader does not prove translated UI completeness, arbitrary sibling
URL parity, sitemap parity or production-domain readiness. Unit tests inspect the
real Drizzle SQL and failure recovery; consumer native tests exercise publication,
deletion and noindex against isolated synthetic CMS rows.

The pricing page and its subscription template use the exact pricing override set.
Blog page one uses the published blog overrides. Each subsequent page retains its
page number in canonical and social URLs. Translated headings alone cannot prove
that a page of articles exists in another language. The blog omits alternate
links after page one. Invalid pages and confirmed empty later pages return 404.

For registered domains, wrap page metadata in withMetadataSite. Next renders
parent and child metadata independently. The callback receives the registered
primary origin and resolves canonical links and language alternatives within
that request. The scope ends with the callback. Avoid mutating global site
configuration when serving a request. Unregistered hosts fail before reads.
Standalone installations retain their configured canonical URL.

### Future overrides and concurrent changes

Use `publishedPageWhere` for direct public reads. Only the server override cache reads a candidate and its date before deciding whether to expose the fields. A future candidate returns the coded fallback and skips the negative cache. The release time itself needs no invalidation for a published candidate. A row in Scheduled state still needs the worker to transition it to Published.

A local invalidation or a received Redis event advances each cache revision. An older in-flight lookup cannot put its result back into the invalidated cache. Link keys include the fragment. Unresolved targets and translation fallbacks are retried on subsequent reads. Cross-process invalidation still requires Redis.
