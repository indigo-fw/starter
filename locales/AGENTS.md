# Locales — AGENTS.md

PO files: `locales/admin/*.po` (dashboard) + `locales/public/*.po` (frontend). Compiled JSON in `locales/build/` is gitignored — `bun run init` compiles it on fresh installs.

- **Pipeline:** `bun run i18n` — extract strings from source → compile PO → JSON.
- **Machine translation:** `bun run i18n:translate` — DeepL, only locales enabled in `LOCALES` (`src/lib/constants.ts`); needs a DeepL key in env. Explicit target bypasses the filter: `bun run i18n:translate fr`.
- After changing any `__('…')` source string, re-run the pipeline — untranslated msgids fall back to English at runtime.
- Locale routing/fallback rules live in `src/app/AGENTS.md`.

Implicit and explicit General markers share a PO key and merged references.
Read scripts/i18n/EXTRACTION_NOTES.md before changing extraction or retention.
Extraction retains all plural forms and continued fields. Runtime compilation
requires a reviewed mapping for more than two forms; never discard extra forms
or replace malformed catalogues with English defaults.
