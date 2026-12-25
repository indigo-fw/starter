# Installed dependency snapshots

The pure tooling in installed-dependency-snapshot.ts captures and materializes an already installed declared package graph. It never installs dependencies, runs lifecycle scripts, imports application configuration, starts the app or accesses a database. It is a building block for independent local runtime verification, not a release command.

## Read-only audit

From an installed Indigo application:

```powershell
bun --no-install run scripts/verify-installed-dependencies.ts
bun --no-install run scripts/verify-installed-dependencies.ts --mode=build
```

Explicit --project=ABSOLUTE_APP and --dependencies=ABSOLUTE_NODE_MODULES choose local inputs. Runtime mode starts with dependencies and optionalDependencies; build also includes devDependencies. Every installed declared peer is checked and included, including optional peers present in the chosen graph. Missing optional edges are recorded. This is an unpruned installed dependency graph, not a runtime size estimate. Help and malformed/mutating flags do not capture or write anything. The CLI prints a bounded summary and never materializes a directory.

## Proof and copy contract

captureInstalledDependencySnapshot returns a frozen manifest and an opaque process-local proof. Each declared edge requires the installed package identity and a matching registry semver range. Explicit npm aliases are supported; a mixed peer range containing a dist-tag is accepted only when a complete semver OR alternative independently proves compatibility. Unresolved tags, local/workspace/Git specifications and nonempty project overrides/resolutions refuse. No network lookup interprets those inputs.

The manifest contains relative mount paths, exact versions, edges, file hashes/sizes, project/lock hashes and a deterministic digest. Public metadata has no absolute source paths or file bodies. Package aliases must canonicalize inside the explicit dependency root. Their payload is copied into regular directories. File redirects, case collisions, private/local credential paths and unsupported file kinds refuse. Declared cyclic/multiple-version graphs are bounded; package count, edges, file count, bytes, path length and depth have fixed limits. The complete metadata graph is validated before package payload hashing. Explicit npm names are looked up as packages even when Bun also treats that name as a built-in.

materializeInstalledDependencySnapshot requires an absent absolute destination with a real parent, outside the input project and installed package roots. It first rechecks project/lock evidence, manifests, exact package resolutions and source file inventories. Exclusive copies are verified against the captured file hashes. verifyMaterializedDependencySnapshot checks the entire output independently of the installed inputs and refuses missing, extra, redirected or changed files. A forged or serialized proof cannot authorize a copy. A failed copy does not produce a success receipt; the caller must reconcile any owned partial output and live processes before cleanup.

materializeInstalledDependencySnapshotAsync provides the same complete snapshot
contract with at most four concurrent byte copies. It shares the synchronous
source preflight, performs exclusive copies, rechecks destination directories
after each async copy, verifies every copied hash and checks the complete output
inventory before returning the original manifest. After a copy fails it starts
no further work and awaits all active copies before rejecting. Callers must await
that promise before inspecting or cleaning partial output. It does not install,
import or execute dependencies. Existing synchronous and selected-copy APIs keep
their signatures and checks. The parallel copier does not add atomic protection
against a malicious concurrent filesystem writer or qualify native runtime ABI.
The 2026-11-08 Windows snapshot/CLI group passes 78 focused tests, including
asynchronous source drift and drained-copy failure, strict focused TypeScript and
touched lint. The migration compiler fixture also passes the uninstrumented full
tooling suite with its original setup deadline. Earlier setup timeouts remain
diagnostic evidence; this does not guarantee cold-cache or contention timing.

This is not an atomic filesystem snapshot against a malicious concurrent writer. Keep reviewed inputs stable and outputs frozen through their use. The copier captures package payload bytes; it does not establish executable modes, binary ABI/native-addon compatibility, registry authenticity, lockfile resolution, omitted-module pruning, licences, entrypoint/worker closure or the application's behavior. Hashing lockfile bytes is not checking those bytes against installed resolutions. Keep the existing runtime-artifact/physical source omission gates separate: this full package copy is not automatically valid input for the pruned runtime artifact inspector.

## Local evidence, 2026-10-28

Both framework and private consumer pass 78 focused cases across snapshot, CLI and existing private-runtime-tracing tests, strict TypeScript and zero-warning touched lint. Cases include aliases, cycles, multiple versions, optional/peer edges, source/output tampering, explicit installed-root resolution and a native Node import after the original fixture install is hidden.

A separate real installed Next 16.2.1 / React 19.2.4 / React DOM 19.2.4 / Zod 4.3.6 graph materialized 26 packages, 11,534 files and 342,630,394 bytes without symlinks. Native Node ran the copied Next version command and actual React/Zod imports. Filesystem permission checks refused the original install, and synchronous module hooks kept 104 and 132 file resolutions inside the copy. An independent exact output recheck passed; the owned copy was removed. This selected-package proof did not build/start the product or exercise native addons/workers. Node's permission model is not a security sandbox for hostile packages; see the [official Node 22 documentation](https://nodejs.org/docs/latest-v22.x/api/permissions.html).

The actual full private install currently refuses before copying: @tiptap/extension-table 3.22.1 requires @tiptap/core and @tiptap/pm ^3.22.1, while those installed versions are 3.21.0. @tiptap/suggestion 3.22.1 has the same prerequisite. Owner manifests, lockfiles and installed packages were preserved. A reviewed isolated dependency alignment and complete graph audit remain prerequisites for full application packaging. Do not reinterpret the successful selected-package fixture as a full product acceptance.

## Isolated lockfile candidates

Three public-registry lockfile-only experiments ran in ignored owned fixtures with sanitized environments, owned caches and lifecycle scripts disabled. No packages were installed, and both owner manifests and locks were rechecked byte-for-byte afterward. Resolver exit zero is not acceptance: updating only core/PM to 3.22.1 retains nested 3.21.0; requesting all fourteen root Tiptap packages at 3.22.1 lets Bun select newer 3.32.0 transitives and emits incompatible peer warnings. Neither is suitable to consume as verified alignment.

An all-root 3.32.0 candidate has one Tiptap version and no resolver peer warning, but changes 72 lock package records, including ProseMirror dependency updates/nested copies. It has not been installed, editor/type/app tested or adopted. A consistent exact dependency set and full isolated graph/editor/application verification remain required; existing owner manifests, locks, modules and servers stay unchanged. Per-candidate hashes and results are in the dependency snapshot checkpoint. These experiments do not resolve the full artifact gate.

## Bounded lookup and fourth alignment candidate, 2026-10-28

Nested package lookup now considers only search directories inside the explicit installed root. Unrelated ancestor packages cannot affect capture or subsequent source revalidation. An absent optional peer is recorded as absent even if a different host install has that name; a required dependency is never satisfied outside the selected root. In-root aliases whose canonical targets escape still refuse. Two reproduced regression cases cover those boundaries; version/containment failures remain strict, and an escaped-package diagnostic now names the requested package.

A fourth candidate pins all 36 Tiptap packages at 3.22.1, restores the actual fourteen direct Tiptap declarations and passes Bun frozen-lockfile validation. Only 31 Tiptap lock package records change; other locked packages remain exact. A complete corrected private source snapshot typechecks with original-app filesystem reads denied and passes 35 actual editor/content cases on that candidate. Neither owner's package/lock/install was changed.

Two clean fixture installations failed with Windows cache-rename EPERM errors. For regression testing only, the second fixture's four absent packages were repaired from exact same-version verified installed payloads, including Next's exact nested PostCSS. The strict copier verified 9,769 moved files/160,393,986 bytes. Clean-install success is explicitly false. Failed caches/obsolete outputs were reconciled and removed; the successful complete source/candidate fixture remains ignored for further work.

The complete runtime graph still correctly refuses another existing peer mismatch: @swc/core 1.15.21 accepts optional @swc/helpers >=0.5.17, but the installed helpers are 0.5.15, also Next 16.2.1's exact requirement. A reviewed nested resolution, clean installation and complete graph/native/production packaging proof remain required. No untested dependency candidate was adopted.

## Verified clean aligned locks, 2026-10-28

The tracked framework and private-consumer manifests/locks now adopt fourteen exact Tiptap 3.22.1 declarations with 36 aligned packages. Nested SWC helpers 0.5.17 and Vite esbuild 0.27.4 satisfy their optional peers while preserving Next helpers 0.5.15 and Drizzle esbuild 0.25.12. Each scoped patch changes 31 existing Tiptap records and adds 28 nested peer/platform records; every unrelated package/declaration remains unchanged. Private-only migration dependencies are not added to the framework.

Two independent clean Windows TEMP .agent-tmp installs pass frozen-lock/script-disabled installation, strict complete build graph audit, 134 focused tests, whole-app TypeScript with original repository reads denied, and zero-warning touched lint. Selected native SWC/esbuild transforms pass. Owner installs and running servers were not changed; the older installed graphs can still refuse until their owner-controlled frozen install. Earlier E: EPERM failures/repaired regression fixtures remain failures, separate from the new clean receipts.

Complete graph metadata/payload proof does not certify new production/browser/worker/route acceptance, other platforms/native/model assets, pruned paid-code closure or independent partner runtime. Retain the source-route qualification in LOCAL_APPLICATION_PREVIEW_NOTES.md and continue those artifact gates. No identity/auth/site/age implementation, owner DB/server, real service, moderation or Git/deployment operation changed.

## Trace-selected runtime files

captureInstalledDependencySelection accepts a process-local installed snapshot proof and a nonempty explicit list of exact captured file paths relative to node_modules. It binds a new opaque proof to the selected paths and original snapshot digest. The nearest selected package manifest and root LICENSE/LICENCE/COPYING/NOTICE files accompany each package. Nested package versions remain distinct. No entry point, dependency trace, optional dependency decision or runtime closure is inferred. dependencyClosureVerified stays false. Use independently verified emitted imports and frontend/server/native/asset traces to choose paths.

materializeInstalledDependencySelection reuses the full snapshot's source, metadata, lock, resolution, redirects, overlap, byte and exclusive output checks. It verifies the original full install is unchanged before copying only the selection. It never imports packages or runs install scripts. A failure returns no acceptance receipt and may retain a partial output for explicit reconciliation. verifyMaterializedDependencySelection checks exact selected file hashes and inventory, including extra empty directories and redirects, without consulting the original install. Forged or serialized proofs refuse. Existing full snapshot APIs retain their original behavior.

Notice selection and runtime inspection share one inert-filename rule. Root COPYING and labeled licences such as LICENSE-MIT are supported. Notice-like executable/native/script names are not supplemental files: they require actual dependency traces. Inspector exceptions also require a package.json beside the notice; arbitrary nested assets/LICENSE does not bypass closure checks.

### Dependency placement in retained packages

Capture keeps a transitive package at its actual lookup path when that path is a normal candidate. A nested package can be discovered before the version at the project root. Giving the first version the root name would invalidate file hashes and could make an absent optional package visible to a sibling. Aliases still have to resolve inside the explicit install. Before issuing a snapshot, verify the final nearest mount for every dependency, peer and missing optional edge.

Use the build graph for the exact frontend traces, including tooling dependencies referenced by the build. Select only the traced runtime files, required package metadata and licences. Recreate older snapshots and derived selections before combining them with current traces. A portable selection still requires a successful detached runtime test.
