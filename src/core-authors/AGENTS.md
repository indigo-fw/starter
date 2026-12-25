# core-authors — AGENTS.md

Multi-author system with profiles, author pages, and polymorphic content attribution. Decouples editorial identity from user accounts (`cms_authors` has an *optional* `userId` link; `cms_author_relationships` is a polymorphic junction so any content type can have authors).

## Content Type Integration

Enable in `src/config/cms.ts` per type: `postFormFields: { authors: true }`, `authorInJsonLd: true`.

## Key Helpers

Author profiles have one stored bio. The default-locale profile is canonical and
listed in the module sitemap. Localized views list articles in that locale and
stay noindex until separate bio translations exist. The public profile reader
must not expose the optional account link.

Non-obvious: `syncAuthorRelationships` **replaces** all authors for an object (not additive); use `batchGetAuthorsForObjects` on list pages to avoid N+1; `generateNewsSitemap` includes only articles from the last 2 days (Google News rule).

## Wiring

`AuthorPickerPanel` contributes the `cms-post-authors` content slot. The post
form submits changed author IDs with `cms.create` or `cms.update`. The installed
module resolves them and replaces the relationships inside the post write
transaction. Omitted IDs preserve the current byline, and an explicit empty
list removes it. The standalone relationship API retains its own transaction.

Seed: `seedAuthors()` creates 3 demo authors on `bun run init`.
