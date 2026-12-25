# Isolated native application checks

withLocalApplicationPreview verifies a real current Indigo install without reusing its server, application database or credentials. It reads the current working tree, creates a checked source copy under a fresh absolute Git-ignored .agent-tmp directory, uses an owned loopback PostgreSQL database and advertises loopback HTTP/WebSocket origins. It records source hashes and removes only its owned child, database, dependency junction and source copy. A source copy is not a committed release.

Listener slots now use bounded random ports from 12000 through 19999, below the
default OS ephemeral ranges used by fixture database connections. Both slots are
reserved across migration/build and released immediately before the one owned
application child starts. Occupied/excluded candidates are skipped without
stopping their owners; retries are bounded. Allocation failure releases any first
slot, release waits for both close acknowledgements, and cleanup refuses to drop
the owned database/source when listener or child termination is unconfirmed.
If the second allocation and first-slot close both fail, the branded allocation
cleanup error survives even though no complete lease was returned. Final cleanup
must retain that failure and cannot report process termination as confirmed.
This reduces the released-ephemeral-port collision window; readiness failures
still fail rather than authorizing another process or a changed origin.

The optional afterProductionBuild callback is production-only and runs after the
actual build/storage-trace checks but before application startup. It receives the
frozen owned preview context so capture tooling can retain completed build inputs
even if startup later fails. The secret-free after-production-build.json records
started/completed only; fixture encryption material must never enter receipts.
Both build identity and trace audit are rechecked after the callback. A callback
failure prevents startup and follows ordinary owned cleanup. Existing callers
without this hook retain the normal flow.

## Development and production

The default remains development/API-only. serverRole all explicitly enables owned workers. mode production runs the actual Next production compiler with NODE_ENV production before starting the actual custom server. It does not skip TypeScript, substitute application/auth policies or use a compiler-only result as startup evidence. Compile and server deadlines are bounded; an observation timeout does not authorize starting a replacement process. Inspect the existing live handle/log.

Source collection includes runtime content and docs as well as normal application/module/config/migration assets. Owner environment files, private storage, uploads, Git metadata and hidden agent work are excluded. The source is bounded and refuses redirected input paths. The normal compiler config adaptation supplies a common compiler root for the local dependency junction. Its typed wrapper preserves the original object, one-argument/two-argument or asynchronous config function and phase/context. Native TypeScript tests cover all four forms; no cast or weaker compiler option is used.

Production receipts bind BUILD_ID plus build-manifest.json, routes-manifest.json, required-server-files.json and server/app-paths-manifest.json. Manifest files must be bounded regular non-redirected files; build identity is bounded. Hashes and sizes are re-read after the application journey, so changing a build manifest cannot retain an earlier receipt. A missing, empty, oversized, redirected or changed build is not accepted. The receipt contains hashes only, not manifest configuration or credentials.

The sanitized environment uses MOCK_AI and dry-run email, with no owner provider/biller/mail keys. A fresh generated encryption key is available only to a synthetic fixture callback and never to receipts. Native policy/storage prerequisites still apply. If a product's normal private tables are needed for its fixture, use their canonical definitions in that disposable database; never bypass financial/account/ownership policy to make a test pass.

## Maintained command

From an existing install:

    bun --no-install run scripts/verify-production-application.ts --help
    bun --no-install run scripts/verify-production-application.ts --run --artifacts=<absolute ignored .agent-tmp directory> --server-role=all

--run and a fresh artifacts location are mandatory. Role defaults to api; all is explicit. TEST_DB_URL may provide a plain loopback postgres admin URL whose database is postgres. Remote URLs, application database targets, query/fragment redirection and non-ignored or redirected artifact roots refuse. Supply credentials through local environment management, not the command line, docs or logs. The helper creates a newly named database; it does not apply migrations to the owner application database. Help/invalid argument parsing performs no build or database access.

The command checks actual production login-page rendering and writes production-application-check.json after confirmed cleanup. A consuming test can use the same helper for native authenticated/browser/worker journeys; private identity/customer data is never necessary.

## Evidence and limits, 2026-10-28

The actual private combined app passes production compilation, unchanged custom-server/worker startup and native Chrome chat acceptance against a synthetic loopback LLM. Two accepted inputs cause four bounded model calls, two exact original-debit reversals and zero assistant rows/bubbles. One ignored terminal WebSocket event is deliberately dropped; receipt recovery/reload causes no additional send, charge or generation. Desktop/mobile keyboard/no-overflow and zero page/hydration errors pass. A second fresh build exercises the maintained command itself with production server/worker startup and the real login page. Both builds retain all five manifest hashes through the journey and confirm process/database/source-copy cleanup.

The first production attempt exposed a preview-wrapper TypeScript arity error which development execution had not checked. It was fixed with a typed config signature, then proved by native compiler tests and successful production builds. No application policy or TypeScript check was weakened.

Successful builds emit five tracing warnings: three broad brand path patterns and two publication-storage whole-project traces; broad trace/dependency/native-asset inspection remains a release gate. Host public chrome/chat composition is not a finished design certification. These local checks use a dependency junction and fake providers: deployableArtifact remains false. Self-contained product/frontend/custom-server/worker packaging, omitted-code and dependency/platform inspection, independent partner runtime proof, real provider quality and owner deployment/cutover still need evidence. This is never a deployment command and never commits, pushes or deploys.

## Private runtime trace audit, 2026-10-28

Production checks now capture declared installed dependency identities before compilation and audit native traces before and after the journey. See PRIVATE_RUNTIME_TRACING_NOTES.md for exact refusal boundaries, the 125-trace/zero-private-reference proof and four remaining brand-owned warnings. This supersedes the earlier five-warning count above. Package identity is not full dependency closure or self-contained packaging proof; inspected screenshots still show unfinished host header/footer composition.

## Compiled source selection, 2026-11-11

The production verifier accepts `--compiled-runtime` to select the compiled
runtime trace policy. This mode omits regular `docs/*.json` and `docs/archive/*.json`
engineering receipts from the captured source, matching the existing trace
exclusion. It retains localized docs, other nested JSON, module docs, database
migrations and lockfiles. Symlink refusal and the existing per-file,
aggregate-byte and file-count limits still apply. Ordinary previews keep current root receipts and skip only the archived
engineering JSON directly in docs/archive. These files stay on disk. Neither
mode follows a redirect at a skipped path. The resulting preview still uses the local dependency
install and qualifies a disposable application run.

`--build-heap-mib=6144` allows a larger heap for Next.js and its TypeScript
worker on installations that hit the default V8 heap limit. The supported
range is 4096 to 8192 MiB. Only the isolated production build receives the
fixed memory option. The source verifier still strips inherited Node runtime
options, and the application process uses the ordinary preview environment.

## Source-route coverage correction, 2026-10-28

The exported collectLocalApplicationSource reader now preserves src/app .well-known discovery routes and source-code directories named uploads. Actual uploads outside src, node_modules, hidden local files and private-storage stay excluded. The selected root must be absolute/canonical; redirected source entries and existing file/count/byte limits still refuse. Four focused source tests and the existing preview-boundary cases pass.

The previous global uploads/hidden-name filters omitted both OAuth discovery route implementations and the upload-serving API route from the private copied app. Those implementations were not edited. Earlier production/chat/worker journeys remain evidence for the copied behavior they exercised, but do not establish complete route/source coverage. Repeat production compilation, startup and relevant route acceptance through the corrected collector before claiming that broader coverage. The complete corrected app source snapshot passes native Node TypeScript with original-app reads denied; that check is not a production server/browser run.

## Preview test location independence, 2026-10-28

Refused absolute artifact test paths are built from the filesystem root, not the current checkout. A clean copied app can itself live inside an ignored .agent-tmp ancestor, so cwd is not evidence of a path outside that scope. The same refusal assertions remain and the runtime artifact guard is unchanged. All 134 focused cases pass from actual clean code-only snapshots for framework and consumer. This is dependency/type/unit evidence, not the still-required corrected-source production/server/worker/route rerun.

## Separately installed preview dependencies, 2026-10-28

withLocalApplicationPreview accepts an optional dependencyRoot. The maintained production command exposes --dependencies=<absolute node_modules directory>. Omitting it preserves the existing checkout-install behavior. An explicit selector must be canonical, name node_modules, and sit beside package.json and at least one recognized lockfile whose exact bytes/inventory match the selected source project. Redirected/oversized metadata, missing dev dependencies and incompatible installed peers refuse before any preview database is created. The existing strict complete build graph captures package metadata/payload hashes without importing or installing packages. Selected project/install metadata recheck afterward; copied package/lock source bytes must match the captured evidence. The source collector now preserves all five recognized root lockfile names.

The optional receipt field dependencySnapshot summarizes the explicit graph and dependency-snapshot.json records its exact inventory in the ignored artifacts directory. Both source and installed inputs must stay stable throughout the check. This does not parse a lockfile to prove installed resolution or certify registry authenticity: a separate reviewed frozen clean-install receipt remains necessary. Package contents/metadata are not executable-mode, CLI shim, platform/native/model, licence or pruned paid-artifact proof. Existing no-deploy, loopback disposable database, temporary source, junction, mock-service and cleanup boundaries remain unchanged. Turbopack still requires source-copy and selected dependencies to share a filesystem volume.

Local tooling evidence: both repositories pass 136 focused cases across eight files, whole-app TypeScript and zero-warning lint on all six changed code/test files. New cases cover external selection while a deliberately incompatible owner install stays unchanged, required build dependencies, incompatible optional peers, manifest/lock mismatch and inventory, canonical/redirected roots, metadata size/redirect checks, exact source binding, CLI validation/help and source lock preservation. Production/runtime evidence is separate and must be recorded only after the actual run completes.

## Startup timeout diagnostics, 2026-10-28

The existing 180-second readiness deadline and original failure remain unchanged. Before cleanup on that timeout, the verifier attempts to record startup-timeout.json with the owned child state and at most 32 connection/wait/blocker/query-hash rows from its own disposable database. It captures no SQL text, values, error messages or unrelated process fields. The diagnostic itself has a two-second limit and always clears its timer; invalid data, query failure or slow metadata produces a redacted unavailable/timeout state. An I/O diagnostic failure cannot replace the original startup error or prevent normal cleanup. No retry, policy bypass or owner-database inspection is added.

The earlier intermittent module-startup timeout was not reproduced by bounded module-by-module, cold/concurrent initialization and three cold starts of the actual production server. Those are diagnostic probes, not acceptance or evidence that a root cause is fixed. The new focused diagnostic failure/privacy/timer cases extend the current passing suite to 144 cases/nine files in both repositories, with whole-app TypeScript and zero-warning lint on eight changed code/test files. Production/browser evidence remains separate until a full fresh run returns after cleanup.

## Aligned corrected-source production acceptance, 2026-10-28

A fresh actual private-app production build/typecheck, unchanged custom-server/all-role startup and native installed Chrome journey pass with explicit separately clean-installed dependencies. The strict selected build graph contains 1002 package instances, 55223 files and 921304619 bytes. Both discovery endpoints and synthetic upload-serving/missing-file HTTP paths are emitted and pass. Five build manifests stay unchanged through the journey; 128 native traces contain zero runtime-storage references and four captured dependency links.

Eight coherent settled viewport states, JavaScript-disabled first-paint chrome, Home/return navigation, two exact original-debit refunds/four bounded fake-model calls and dropped-WebSocket recovery without replay pass with zero page/hydration errors. No customer media, real provider/biller/mail or owner database/server/install was used. Owned processes, newly named database and source copy are cleaned up. The completed route/source proof supersedes the earlier pending corrected-source production rerun for the three omitted routes. It does not certify every route, cam playback, physical keyboards/all engines, pruned paid-code/platform/native/model/licence closure or a self-contained partner artifact.

Earlier browser-path, immediate resize-measurement and module-initialization-timeout failures remain distinct records. Installed-browser preflight and coherent bounded geometry retained every original bound; the full app shows its cam landscape layout settling by 64 ms, with a matching confirmation at 173 ms. A broken-layout negative probe still refuses. The one startup timeout was not reproduced by cold/concurrent module probes, three cold actual-server starts or the final fresh journey; its root cause is not claimed fixed. The bounded redacted timeout diagnostic is now available for a recurrence. Four existing brand build warnings and a next-intl environment-fallback runtime warning remain recorded. The overall product/artifact/source/provider/community gates stay open.

An explicit compiledRuntime: true option now selects the production-only trace transform in the copied compiler wrapper. Ordinary previews are unchanged. See [COMPILED_RUNTIME_TRACING_NOTES.md](COMPILED_RUNTIME_TRACING_NOTES.md). The option does not itself create or certify a source-independent artifact; final assembly and native runtime acceptance remain mandatory.

## Physical production preview profiles

An explicit sourceProfile selects the same required/dependent/paid-access module boundary as the source verifier before any preview database is created. Omitted module directories, owned project wrappers and stale generated glue are removed from the copied input. A fresh selected module config is captured in the source manifest and normal sync regenerates its integration in the disposable copy. Private integration requirements still refuse unsupported selections; no source policy, identity or authentication file is patched. If a retained compiler profile is supplied it must exactly match this physical selection. Leaving sourceProfile absent preserves the existing installed-profile workflow. The receipt records the resolved sourceProfile and profile-selection.json retains its exact boundary. Runtime and release proof still require an actual production build, trace inspection, artifact/native execution and platform/partner acceptance. Shared immutable migration history is preserved; removing a module never authorizes dropping database data.

The maintained production command accepts an optional paired --source-profile=<absolute JSON file> and --source-profile-sha256=<SHA-256>. The strict JSON contains name, modules and availablePaidModules only. Missing pairs, duplicates, unsupported fields, excessive inputs, redirects or changed hashes refuse before any build/database. This is explicit build access, not commercial licence validation. Help and argument parsing do not read the profile file.

An explicit migrationEntry: true paired with runtimeEntry retains the migration compiler output before ports, database creation or Next compilation. It reuses only the exact checked server source/profile descriptor and writes separate operator receipt/output/failure paths. Both entries bind one physical source selection. No source-size limit is raised or Next build output scanned as source; operator SQL is captured separately from the unchanged source data. Default previews do not compile a migration entry.

## Canonical loopback HTTP origin

Use localhost for the preview HTTP origin and derive the configured hostname from that origin. NextURL normalizes loopback IP literals to localhost; configuring 127.0.0.1 makes a localized rewrite cross that origin boundary, creating another HTTP/proxy pass that loses the original locale. This correction affects only owned previews. PostgreSQL validation, random ports, isolated credentials and cleanup are unchanged. The later cookie-host correction below makes both browser listeners use the same localhost hostname. German, explicit English and default login returns must preserve their bounded query hints and replace spoofed locale/search headers.


## Effective module configurations, 2026-10-31

Selected profiles retain the captured project's effective module metadata instead of replacing every module with its default export. Community variants, router/schema additions, immutable owned SQL, named awaited setup, workers and other declarative ModuleConfig fields survive selection. A strict bounded schema rejects unknown/lossy metadata rather than silently discarding it. Modules retain the project order except where registry dependencies must start first. References to omitted module code refuse the build; the source profile still requires explicit paid build access.

Configuration evaluation uses a fresh Bun process over an owned temporary copy of the exact captured source. It does not reuse the calling process's import cache, read live project files, load .env or inherit application secrets/runtime injection options. Module configuration is trusted build code; this is reproducible evaluation, not a sandbox for arbitrary untrusted code. Startup paths are retained as metadata and never imported as registrations during capture. Private integration declarations, source ownership and pinned data assets are verified against that same captured tree. The node_modules link and temporary tree are removed after the child terminates, including refusal paths.

The rendered indigo.config.ts contains only the selected validated data, with a ModuleConfig type check. It does not retain imports into omitted module defaults. Baseline and effective projectFiles ownership are combined so removing an override declaration cannot orphan a paid wrapper. The unselected preview still preserves its original source directly. No schema, runtime setting or database is changed by selection.


## Interrupted preview ownership

Before creating its disposable database, the preview writes a secret-free preview-ownership.json binding the exact database name, source copy, manifest and loopback origins. After spawning its server it records only the owned PID and source path in preview-process.json. Normal cleanup still writes cleanup.json after checking process, database and source removal. These receipts support recovery after a host interruption; their presence alone never proves a process is live or authorizes deleting an unrelated database. The helper never records passwords, fixture encryption keys or session credentials.

The selected configuration exports an explicitly typed ModuleConfig array, including when all optional properties are absent. A satisfies-only literal inferred a narrower array and broke microphone-route consumers in free profiles; the focused TypeScript regression reproduces and covers that failure. Generated profile configs are captured build inputs; normal project installation and module editing keep the original owner configuration.


## Startup-dependent synthetic fixtures

An optional trusted prepareDatabase callback runs on only the newly created disposable preview database after the unchanged normal migrator and before compilation or server startup. It receives the owned database client and exact loopback HTTP/WebSocket origins, never the admin connection, environment or owner database. The callback is captured before asynchronous work and its context is frozen. Normal cleanup removes the database and source even when setup rejects; no server is started in that case. Secret-free database-preparation.json records started/completed only. The callback does not authorize modifying source, bypassing identity readers or enabling external services. Existing previews without a callback retain their normal flow.


HTTP and WebSocket listeners now both advertise localhost, with distinct random ports. The previous HTTP-only canonicalization left WebSockets on127.0.0.1, so a real localhost session connected anonymously and could not subscribe to its owned conversation. The helper uses localPreviewOrigins for both; no session cookie is copied, forged or widened, and application authentication remains unchanged. Native browser acceptance must verify exact connected user identity and chat subscription before claiming live-stream delivery or withholding.

## Explicit synthetic checkout preview

An optional paymentFixture composes the guarded local payment adapter only in a disposable development snapshot. It pins the original project payment configuration and records the exact substituted bytes in the source manifest and result. It accepts no arbitrary replacement code, requires both payment/subscription modules, and refuses production builds or compiled artifacts. Only the external processor configuration is substituted; actual auth, ownership, checkout, webhook, subscription and ledger code remains current. The Stripe route is a test transport alias, not a claim of Stripe SDK or merchant certification. Normal project configuration and production provider activation stay unchanged.

The optional `--offline-fonts` production check supplies fixed local CSS for Geist and Geist Mono to the isolated Next build only. Other font requests fail. The result records `offlineFonts`. This checks compilation and startup without fetching Google Fonts. It cannot certify font assets, typography, layout measurements or a release package. Normal builds retain their original fonts.

Preview source collection skips regular `drizzle/meta/NNNN_snapshot.json` files used only to generate future migrations. Both modes retain the journal and executable SQL. Snapshot names do not exempt symlinks from rejection. File and aggregate limits are unchanged.

For the current application use `--installed` instead of a profile file. It derives modules and project ownership from the captured effective configuration before synchronization. With `--compiled-runtime --installed --compiler-sha256=<lowercase SHA-256 of the launching Bun executable>`, the preview retains both verified entries before database creation. The operator and server must compile from the same materialized selection. These flags do not install dependencies or qualify a detached release. The ignored artifacts directory must be outside the application source tree.

A pinned installed preview starts the compiled server through the serialized Next configuration and uses the compiled migration runner twice on its fresh PostgreSQL database. The source digests must match. The preview rechecks emitted files against the captured receipts and compares ordered migration history before accepting startup. The source copy and linked dependencies are still present. A pass cannot demonstrate detached package closure.

A stable but incomplete history cannot pass the compiled preview. Every Drizzle row must match its numbered journal entry, SQL hash and timestamp. Every generated module migration needs exactly one matching receipt. Operator packaging also rejects missing, extra or reordered Drizzle assets before creating the destination.

## Detached local API verification

Run scripts/verify-production-application.ts with the reviewed Bun binary and --no-env-file --no-install. Supply --run --installed --compiled-runtime --compiler-sha256=<hash of that binary> --detached-runtime --server-role=api --offline-fonts --build-heap-mib=8192 --artifacts=<fresh absolute ignored directory under .agent-tmp>. Use a disposable loopback TEST_DB_URL ending in /postgres. The ignored workspace must be outside any ancestor node_modules. The ordinary in-repository preview folder cannot prove this. Use a separate local scratch repository with that ignore rule. The checkout needs an existing local install, and the build uses a temporary dependency junction. Only the detached package starts the server in this mode. Do not combine with a dependency override or capture hook.

The local preview owns the stage and package as siblings of the build source. Its existing cleanup removes these copies with the source after child shutdown. The small inventory and receipts remain under the chosen artifacts directory. The assembly requires the exact compiler receipt, ordered source digest, production trace policy, rehashed data and dependency snapshot. Check the installed server, launcher, Next bootstrap and tracer before refreshing their pins. The production-only bootstrap trace delegates already covered files to frontend traces. It excludes only the development bundler, development server, TypeScript integration and SWC loader for the pinned code with serialized production configuration. The other server dependencies are traced without those exclusions. Warnings fail verification.

detached-preview.json records an inspected pre-start inventory. Require production-application-check.json for actual startup, login HTML and script, discovery, native image processing and successful cleanup. Neither receipt approves deployment, other server roles, live providers, cross-platform installation, a customer import or a production CDN.

The local preview explicitly sets INDIGO_PREVIEW_LOOPBACK=1. Temporary port reservations and both server listeners bind 127.0.0.1. The advertised localhost URLs still match across HTTP, cookies and WebSockets. Any other supplied flag value refuses startup. Without this preview-only setting the normal server keeps its existing default bind behavior.

The compiled import inventory also checks Node createRequire(import.meta.url) calls and top-level constant loaders in emitted chunks. Native require and resolve sites must have literal names and use the emitting chunk as their base. The compiler metadata alone can omit these edges. Rebuild previous receipts before relying on native package coverage. This check covers the supported emitted forms, not arbitrary JavaScript metaprogramming.

### Optional customer check for the detached API

Add `--check-account` to the installed, compiler-pinned detached API command with `--offline-fonts` when the installation has email registration, Slovak and German, and the subscription module with a free initial account. Leave it off for other profiles. The preview already forces mock providers and dry-run mail. The check compares the preview root, origin, database name and source digest with its ownership record before signup.

The check signs up a synthetic address under example.invalid, checks the unverified Slovak account and one session, requests a password reset from the German locale and requires one active reset proof without a language change. The three customer billing reads must agree on the new account and keep processor identifiers private. The same synthetic sign-in must return private JSON and ZIP attachments through the settings form endpoint. The check verifies the signed-in identity, archive framing and entries. It refuses a stale form before sign-out and the old cookie after sign-out for both formats. Only counts enter the receipt. A real sign-out must remove the session. Replaying its cookie must return 401 or 403 on each read. The receipt only adds success flags and counts under result.syntheticAccount. This check provides no evidence about delivery to a mailbox, imported users or merchant settlement.
