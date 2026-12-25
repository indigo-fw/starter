# Project template review

Module implementation is updated upstream. Project-layer templates remain customer-owned. `indigo add` now records the exact SHA-256 baseline of files it copies, or existing files that match the template byte-for-byte, in `.indigo/template-bases.json`. Existing customized files are preserved and remain untracked. No template content, project content or credentials are written into the receipt.

`bun run indigo templates core-chat` is read-only and reports paths, hashes, the review digest and states. Add `--diff` for bounded project-versus-current-template text diffs. Binary, invalid UTF-8 or large diffs are explicitly omitted. No Git, network, install, database, sync, migration or provider operation runs. The module must already be installed. Review itself does not create `.indigo` or change a baseline.

States distinguish an upstream-only change, local customization, changes on both sides, an unknown existing custom baseline, missing project files and retired templates. A retired template never authorizes deleting its project file. A missing file is not automatically recreated by review. An untracked existing file does not become a known baseline just because review was run.

After manually reviewing and merging the changes, the owner may explicitly acknowledge the returned digest with `bun run indigo templates core-chat --record-reviewed=<review-sha256>`. This writes reviewed upstream hashes only, preserving every project file. A changed template, project file or recorded baseline invalidates the digest and refuses before acknowledgement. Future upstream changes are then compared with that reviewed baseline. Missing or retired files remain visible until handled deliberately. This does not certify that the customer's merge is correct; run its relevant tests before acknowledging.

Flat module email templates install under `emails/en`. Explicit `emails/<language>/<name>.html` templates keep their two-letter language folder. The installer refuses overlapping destinations before writing. Omitted modules exclude their declared project email files from the root of the source and runtime packages. Other templates install under `src`. It rejects secret/reserved paths, module implementation destinations, symlinks/junctions, non-regular files, malformed receipts and bounded-inventory overflow before scaffolding. New project files use exclusive creation and existing files are never overwritten. Receipt writers take an exclusive local lock and publish a complete JSON receipt by rename. A crash can leave a lock or pending receipt; inspect the owning process and files before manual recovery, never delete another live writer's lock or guess an old baseline.

The normal existing `indigo add`/`update` commands retain their separate Git/sync/migration behavior. The template review command does not make those commands safe under a no-commit/no-migrate instruction. Framework/private owner checkouts are not automatically scaffolded or adopted during implementation of this feature; acceptance uses disposable directories only.

The module removal command keeps customized or untracked email files. A mail
file is eligible for cleanup only when its module still declares it, its
template still exists and the current project bytes match a recorded
installation baseline. Package exclusion works independently of disk cleanup.

A receipt from an older installer may record an extra English directory before an explicit locale. Review lists that exact former destination as removed upstream. Scaffolding leaves its content in place and never transfers its ownership to the corrected destination. Check any edits at the old location before retiring the old file manually.
