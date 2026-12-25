# Compiled runtime tracing

Current compiled external entry identities can be checked with
runtime-import-resolution.ts before reusing a retained trace inventory. Read
RUNTIME_IMPORT_RESOLUTION_NOTES.md. Entry resolution/hash checks do not replace
complete tracing, native closure or source-free runtime qualification.

withCompiledRuntimeTracing is an explicit packaging transform. The ordinary Next configuration and development preview stay unchanged. withLocalApplicationPreview accepts compiledRuntime: true only with production mode and adds the transform to its owned copied compiler wrapper. Operator includes/excludes, native external packages and explicit model/licence includes remain intact. Neither owner config nor delegated implementation is edited.

Project TypeScript/JavaScript implementations under src, scripts, migration and i18n, root compiler configuration, agent guides, root lockfiles and build migration snapshots are excluded from runtime traces. Emitted Next code and node_modules implementations are not excluded. Module SQL, module/project MDX docs, content, email templates and built locale data remain explicit data inputs. Database SQL checksum/size/ownership/readiness checks remain unchanged. Additional project runtime assets must be explicitly included by the project's config.

This prevents broad metadata/directory discovery from shipping development code. It is not proof that every runtime dependency is available. Retain exact trace/hash evidence, project models/licences, compiler output and dependency projections; inspect the complete regular-file package and run its app/workers with original sources unavailable. No trace warning is waived, path escape accepted or runtime failure ignored by this transform.

Explicit compiled mode uses the installed Next CLI under Node with webpack and an explicit common tracing root. Ordinary builds retain Bun and their existing default compiler. This avoids Bun-specific directory aliases in native dependency traces and uses the frontend compiler form already supported by the artifact inspector. A successful build remains required; this compiler choice does not waive dependency/platform warnings or bypass runtime checks. Node must be available to the build tool.

Next 16.2.1's final Windows exclusion matcher receives path.join backslashes and can miss exclusions that match after normalization. applyCompiledRuntimeTracePolicy verifies the emitted required-server-files config contains this complete explicit policy, then corrects only those declared project/build references after the build. It records each original/new trace hash and exact removed references; every remaining reference stays unchanged and ordered. Dependencies, native/model data, emitted Next code and public scripts cannot be removed by this classifier. SQL/docs data remain present. Missing/invalid/redirected/oversized inputs, configuration disagreement and changed files refuse. The owned preview writes compiled-trace-policy.json before native storage trace auditing and startup. This is trace policy application, not dependency closure acceptance; actual source-free runtime testing remains mandatory.

Explicit privateRuntimeStorage composition additionally applies only the private
volume exclusions declared by that same build. It requires both route and
bootstrap declarations, rejects source/dependency/build directory overlap and
refuses standalone output that may already contain copied bodies. Customer
objects are never read or changed. Private reference receipts contain hashes and
root/descendant classifications, not object paths; other edges retain their order.
Default calls preserve the historical source-only policy. The maintained compiled
preview opts in before its unchanged strict storage audit and runtime checks.

An optional runtimeEntry compiler/hash/profile declaration retains the exact verified split custom server before Next writes build output in the same owned source copy. It requires compiled production mode, a pinned canonical compiler, a matched snapshot descriptor and an isolated application-source-* app directory. No owner source is compiled in place. The compiler runs with environment-file loading disabled and sanitized environment, 180-second deadline and 4 MiB output bound. Exact report/file hash agreement is rechecked before runtime-entry.json is accepted. The compiled-server directory stays outside the source copy and survives successful source cleanup. This is source-matched compilation, not recursive dependency/native/runtime acceptance.

Actual source-independent startup found that core/database SQL must accompany core-*/database SQL. Both are explicit runtime includes. Missing invariant data still fails startup; no migration hash or readiness check is bypassed.

Brand source SVGs under src/brand are runtime assets: core-brand validates and reads configured icon/lockup files at initialization. Explicit SVG inclusion preserves this guard; generated public assets alone do not satisfy it. Custom asset paths still need operator tracing includes.


Root docs/*.json and docs/archive/*.json engineering receipts are explicitly excluded in compiled-package mode, alongside the existing Markdown notes. The portable Windows classifier removes only these declared engineering JSON references and the test data below and requires the same complete policy in the emitted route/bootstrap configuration. Locale-subdirectory JSON, module documentation JSON, MDX, dependencies and emitted code remain outside this exclusion. Private operational receipts must not expand an omitted paid module into a runtime artifact through conservative directory discovery; the strict module inspector remains unchanged.

Compiled tracing also excludes JSON fixtures directly under scripts/test-fixtures and under src/**/__tests__. Neither an archived build receipt nor test-only data belongs in the runtime package. Check both route and bootstrap declarations on a fresh build. Do not edit a previously captured trace or assume a prior preview has this policy. The moderation model, its licence, runtime policies, dependency files, translations, database SQL and content assets remain subject to normal inventory checks.

### Installed account mail

The compiled trace omits the installer seed at `src/core/_templates/emails/layout.html`. The app uses the installed `emails/layout.html`. Keep the installed layout, localized messages, brand overrides and vendor assets in the package. A Windows detached run checked the installed layout and 34 account messages, verified the installer seed was absent and exercised signup and reset with a disposable database and dry-run delivery.
