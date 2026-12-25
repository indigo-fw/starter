# Public CMS language metadata

Post-backed content types are registered from CONTENT_TYPES through
post-renderer.tsx. Their declared postType and urlPrefix govern the data lookup,
rendered article, metadata, translation links, related links and generated
structured-data URL. Adding another post-backed type does not require a copied
page/blog renderer. Non-post types retain their dedicated registrations. The
fallback metadata policy is shared in core/lib/seo/fallback-metadata.ts.

Translation-sibling readers have two uses. Ordinary published translations,
including noindex ones, are needed for localized-slug redirects and navigation.
Metadata explicitly requests `indexableOnly: true`, which additionally excludes
noindex siblings. Both uses retain the existing published/non-deleted and
translation-group boundaries. Post-backed siblings also match the source post
type so a page or roleplay translation cannot acquire a blog URL prefix.

Page/blog/category/portfolio/showcase metadata does not fetch or emit language
alternatives when its current record is noindex. The existing fallback policy
still emits noindex, retains its follow policy and points canonical at the default
language. Canonical URLs, authored SEO text and ordinary localized navigation are
otherwise unchanged.

The catch-all route applies preview metadata protection after every normal
metadata result, including unresolved types, missing renderers and caught read
failures. A present preview parameter, even an empty value, forces noindex and
nofollow and clears language alternatives, including inherited ones. The public
canonical and other metadata remain available. Protection does not mutate a
renderer-owned result or change preview-token authorization. Next redirect
control flow is still rethrown.

The renderer tests cover all five metadata registrations. The private consumer's
native CMS fixture covers all four sibling tables with published noindex,
unpublished, deleted, ungrouped and unrelated content, including a foreign post
type. These checks do not establish rendered head, every content URL, sitemap or
production-domain acceptance.

The visible byline and article metadata use explicit published profiles from
the optional authors module. The account that saved a post is private. A
missing assignment, inactive article or unavailable module yields no byline.
Structured data uses canonical profile URLs on enabled types. Fallback and
noindex results omit the head author fields. Manual JSON-LD takes precedence.

### Public language navigation

Post, category, portfolio and showcase renderers register their published
translation paths while the current article is mounted. Include published
noindex translations in the menu even when the head has no alternate links.
Preview tokens are never used to look up sibling drafts. The page register
is separate from canonical metadata and is cleared on unmount.

The menu and suggestion banner both use an explicit language prefix, including
the default, so the proxy can update the preference cookie. A direct target
keeps the query and fragment. If the requested translation is missing, use
the default slug for the normal localized fallback. With neither translation
available, switch to the chosen language's home. A suggestion appears only
when the best supported language differs and a registered page offers it.
