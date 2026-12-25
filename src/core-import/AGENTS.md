# core-import — AGENTS.md

Free module. Content import from external platforms, plus full CMS export.

**Project owns:** Admin import page (`dashboard/settings/import/`). No DI — parsers are pure functions.

## Wiring Into a Project

1. **Router:** Auto-registered via `module.config.ts` → `indigo sync`
2. **Admin page:** Scaffolded from `_templates/` during `indigo add`

## Formats

Live list: `lib/importers/` (one parser per source; surface in `module.config.ts`). Non-obvious: WordPress means WXR (XML) export files; CSV is column-mapped; export emits the native Indigo JSON backup format, which the Indigo importer round-trips.

Legacy UUID helpers are compatibility re-exports from free core/lib/identity/legacy-uuid. Identity and privacy code must not depend on this optional content-import module. Preserve the frozen UUIDv5 algorithm and canonical names; moving the implementation never changes stored identifiers.
