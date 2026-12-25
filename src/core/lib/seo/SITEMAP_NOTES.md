# Indexable sitemap content

`createCmsSitemapFetchers` consumes declared content types, including custom
postType values. A missing sitemapSlug opts a type out. Default CMS readers select
only published, non-deleted rows and exclude noindex where the table has that
field. They retain translationGroup, actual locale-specific slugs and existing
bounded query limits. Optional modules keep their generated fetcher contributions;
a custom sitemapConfig callback remains responsible for its own visibility rules.

The generator emits hreflang only from actual fetched translations. Different
slugs require a shared translationGroup. Locale-independent entities may explicitly
use translationMode=same-slug; store and author fetchers use that contract. An
ungrouped entry still has its URL listed but does not acquire guessed translations.
An ambiguous group with two URLs in one locale emits no alternate map. x-default
requires an actual default-language member. Missing locales are never synthesized.
This corrects the older behavior that advertised every configured UI locale for
every dynamic slug; consumers with locale-independent entries should explicitly
declare the mode when updating.

Static pages may supply an explicit locales set. `resolveCmsStaticPageLocales`
narrows coded routes with live CMS overrides to the published, indexable authored
set, respecting any prior restriction. A coded route with no CMS override retains
its explicitly declared static availability. A database failure is not converted
into an invented fallback locale set. Queries and grouping have no persistent
availability cache.

The application template passes canonicalLocalePath to sitemap/canonical setup.
It aligns localized root URLs with Next's default slash policy while leaving the
ordinary UI localePath contract unchanged. Keep that adapter consistent with a
project's Next slash policy. Normal static unknown modification dates stay omitted.
Large catalogues that exceed the configured reader limits still require explicit
pagination/sitemap splitting; these readers do not certify arbitrary module
publication policy, complete route/asset parity or production readiness.

Category publication dates apply to the sitemap, public detail and list
readers, content links and public search. A missing date remains valid for
published legacy categories. Future dates suppress publication. Robots and
XML URLs use the primary origin of the registered request site. The proxy
checks the host before serving these endpoints without locale negotiation.

### Publication time and discovery

Public post queries require a published, undeleted row with no date or a date at or before the read. Keep future dated coded overrides in the availability query, since an unavailable override must suppress that translation. Filtering the row out of that query can accidentally reinstate a route in every locale. Staff exports and validated previews retain their own rules.

Blog and tag RSS handlers and the optional author template use the request site scope and primary origin. A previously fetched feed can still be cached for ten minutes. The worker claims due scheduled posts and categories in oldest-first batches of 500 per target. The conditional update rechecks status, date and deletion before returning the current title for the audit and webhook. A lost claim emits neither. Delivery of external notifications after a process crash is not guaranteed by this claim.

The same public date filter applies to portfolio and showcase entries in links, lists, search, translation alternatives and XML. These editors offer Draft and Published. The scheduled status worker continues to handle posts and categories only. The CMS v1 responses use private, no-store caching, including key checks and authorized previews. A deployment with shared HTTP caching should expire old API responses when upgrading.
