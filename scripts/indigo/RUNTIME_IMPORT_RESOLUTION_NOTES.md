# Compiled external import resolution

The complete build inventory retains the existing 256 MiB installed-file bound;
actual resolved runtime entries retain the stricter 128 MiB selection bound.
An unused build compiler such as SWC is not a selected runtime dependency.

`resolveRuntimeImportSites` resolves bounded compiler-reported import/require sites
against one canonical installed dependency root. It never imports or executes the
resolved package implementation. Both the resolved path and actual stable file
bytes must belong to the reviewed snapshot. Missing entries, changed bytes,
redirected paths, duplicate/case-alias inventory, ancestor fallback and arbitrary
paths/protocols refuse. Repeated sites deduplicate by kind/specifier; import and
require stay distinct because export conditions can differ.

Native Node and Bun imports are excluded from the file inventory. Bun's `ws`
resolution is accepted only for that exact specifier. Import/dynamic-import
resolution requires the caller's explicitly selected Bun host; require resolution
uses the explicit dependency project's metadata. There is no execution or install
fallback. Callers must independently bind compiler receipts, host identity, complete
dependency manifest/digest and current capture. This helper authenticates selected
entry identities, not transitive closure, trace completeness, native portability,
licensing, runtime qualification or deployment approval. Those checks remain.
