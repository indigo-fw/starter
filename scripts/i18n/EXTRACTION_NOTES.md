# Translation extraction and catalogue updates

Implicit General labels and explicit dataTranslations('General') markers share
one runtime namespace. The writer canonicalizes them to one uncontexted PO entry
and merges their references. This keeps public navigation labels in the base
catalogue even when a paid chat component also uses them. Other namespaces and
semantic contexts remain separate.

When older catalogues contain both spellings, retain the last real translation
in file order. An English default or empty duplicate does not shadow a real
translation. A retained commented translation is reused only when no active
entry exists; an active English choice remains authoritative. Reference-only
changes are written, creation timestamps are retained, and an unchanged next run
is byte stable even with generated plural keys. Unreadable
existing catalogues fail extraction rather than becoming English replacements.

po-entries.cjs is the shared, side-effect-free reader used by extraction,
compilation and message-chunk ownership. It reads continued context/key/value
and indexed plural fields, decodes supported C escapes once and retains every
indexed translation through active, obsolete and restored states. The writer
escapes quotes, backslashes and controls and preserves the existing header,
plural metadata, translator comments and flags. General aliases merge plural
branches independently. Changed plural source definitions require review rather
than silently reusing or discarding translations.

Only the extraction reader enables compatibility for old Indigo raw-newline
fields and literal backslash-u text. It rewrites these as valid quoted PO while
preserving the intended field value, including literal backslash-u spelling.
The compiler and normal reader refuse malformed or unsupported syntax. The
extractor preflights every existing catalogue before writing any; one-shot JSON
compilation parses all locales and chunk config before replacing prior output.
These are validation guarantees, not filesystem transactions after an I/O error.

The current runtime still converts two plural branches to its existing ICU
one/other contract. More indexed branches are retained by extraction, but JSON
compilation refuses them until an explicit runtime plural-rule mapping exists.
It never silently drops branch two or later. Arbitrary GNU plural expressions,
custom locale formulas, fuzzy-review policy and full gettext conformance remain
separate work; existing fuzzy handling is unchanged.

generate-po-write.test.ts, po-entries.test.ts and po-compile-cli.test.ts cover
actual files/CLI behavior, retention/replay, multiline/control escaping, chunk
refs, alias branches, changed-source refusal and invalid-input output retention.
The broader catalogue guard compiles every shipped ICU message and checks its
English placeholders. These checks do not judge translation quality.

A module can declare i18n-fields.json at its src/core-* root. Each exact
module-relative path specifies one literal property and its General contexts.
Named enclosing variables may override the contexts for a subset of entries.
The extractor reads syntax only, normalizes escaped apostrophes for display,
and retains the original entry lines as chunk references. Invalid rules abort
before writing. Keep data keys, numeric IDs and generation prompts unchanged.

Server components may load translators concurrently with other data. The
extractor matches the identifier at the same index in an awaited literal
Promise.all array. It preserves literal namespaces and ignores unrelated
calls, rest bindings, dynamic namespaces and slots after a spread. Local
translator aliases stay within their enclosing block or function.

A client surface can request a smaller view of an existing chunk. In locales/chunks.json
use a named entry such as `"directory": {"from":"chat","include":["src/core-chat/components/character/"]}`.
The full chunk is unchanged. The view selects its keys with at least one source
reference under the listed prefixes. Shared labels owned by the base stay there.
Include dynamically loaded components and the source of contextual enum labels.
Only a full prefix array can be the source. Recompile catalogs before serving.
