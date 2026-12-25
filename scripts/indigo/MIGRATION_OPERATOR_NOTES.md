# Source-free migration operator

parseGeneratedModuleDatabaseDefinitions reads the bounded JSON-only output of the
module database generator without importing application code or its migration
entry. It reuses the normal preflight definition schema and refuses executable,
extended or noncanonical declarations. LF and CRLF generator output are recognized
without rewriting source or SQL. Parsing metadata does not verify or apply a SQL
plan; prepareModuleDatabaseMigrations still validates ownership, bytes and dependency
ordering. The runner separately validates stored history. The renderer normalizes declaration order with the same strict schema before writing the generated file. Keep direct malformed-source tests separate from generator tests.

Installed-profile rehearsals use prepareInstalledPreviewProfile with the captured
installed configuration, not all available manifests. It preserves custom startup
metadata, physically removes omitted code/wrappers and refuses implicit module
installation or a dependency that restores an explicitly omitted module. Available
source alone does not authorize changing the application's module selection.

The runtime compiler has two whitelisted entries: server.ts by default, and the explicitly selected src/scripts/migrate.ts. The internal descriptor-bound compiler CLI accepts --entry migration. Both entries use the same source/omission/hash/graph/output guards. Compilation and packaging do not execute SQL.

emitted-runtime-imports.ts exposes the same strict emitted-load inspection for
separate operator assemblers. Extracting it does not broaden either runtime entry
whitelist or allow opaque imports. Source-specific data operators use their own
private task catalogue and artifact pipeline, not the schema runner's job format.

The separate operator builder avoids fake Next artifacts. Its inputs are a verified migration compilation, SQL/journal capture from that exact source, captured package metadata and a genuine warning-free projected package trace. Every dependency request must match the opaque installed-dependency selection; nearest package metadata and inert root licences accompany those requests. Module SQL must belong to the selected profile. Only historical SQL, the Drizzle journal and owned module SQL are admitted as operator data. Missing, changed, extra, private, redirected and unselected payloads refuse. The final manifest verifies the whole tree without reading the original install or source.

Use scripts/package-migration-operator.ts --help for the explicit hash-pinned local packaging command. It checks target platform, absent outputs, source/sidecar overlap, the frozen dependency snapshot and original trace hashes. It neither installs packages nor runs an application, SQL, Git or deployment action. Keep its input job, manifest and receipt outside the artifact. Application packaging remains restricted to server.ts and its genuine Next build.

The generated migrate.mjs requires exactly --apply and NODE_ENV=production. It verifies platform and every expected copied SQL/journal/code/package payload before importing the compiled entry. Help does not read SQL or contact a database. Run with bun --no-env-file --no-install migrate.mjs --apply and an explicitly configured DATABASE_URL. The original advisory lock, history checks and module SQL hashes are preserved. This is a preflight, not a replacement for immutable deployment storage or the external trusted manifest.

Actual private Windows acceptance used a 19968-byte compiled entry, 96 data files and five package entries with a zero-warning 299-reference trace. The 398-file operator applied 83 ORM and 12 module versions to a new loopback database. A second run changed no receipts. A valid prior module-prefix fixture added exactly core-chat/0007_generation_batches while retaining ORM history, then repeated without changes. Tampered SQL, help and missing --apply caused no schema changes. Original build source, the temporary clean dependency install and trace input were unavailable during execution. Three disposable databases and the execution copy were removed; original inputs were restored and the pristine operator stayed unchanged. This is scoped Windows/private-profile evidence, not all historical/rolling upgrade or free/paid distribution proof. Detailed product receipts live in the private consumer documentation.

### Migration inventory checks for new packages

Keep the exact generated src/generated/module-database.ts in the captured assets directory alongside drizzle and src/core*/database. It is a compiler input for validation only. Exclude it from the shipped file list. Recreate older package jobs from a matching source capture if the file or its compiler receipt is unavailable.

Assembly reads the generated definition as data, checks the compiler fingerprints, matches every selected module and validates dependency order, filenames, byte counts and SQL hashes before writing the operator. Keep operator.nft.json inside the artifact. Retain the trusted external receipt separately. Verification checks the journal again and reconstructs the launcher from the manifest. The new launcher checks the trace and the entire directory inventory before importing the migration entry. Unexpected files, directories and incomplete markers block execution. Use an external directory for logs. Keep the release tree immutable and verify it against the approved external receipt before running the launcher.
