# Private runtime data and native production traces

Runtime uploads and private media are deployment data, never application build inputs. Compose withPrivateRuntimeTracing in next.config.ts with the absolute projectRoot and the deployment's optional privateStorageDirectory. Existing outputFileTracingIncludes, route/global excludes, native packages and model assets are preserved. The helper returns a new config and does not create storage directories.

Defaults cover .private-storage, uploads and public/uploads. Both the configured logical path and its resolved existing ancestor are protected, including a not-yet-created volume and directory aliases. A storage path overlapping the application root or its ancestor refuses. Route patterns stay within the explicit compiler tracing root; Next's process bootstrap has separate absolute exclusions. Literal glob characters are escaped. An application path containing glob characters needs an explicit parent tracing root; the helper refuses an implicit root rather than extending to a filesystem root.

Both exact volume roots and descendants are excluded. Webpack can retain a
directory stat/readdir reference even after excluding all files below it. The
audit still refuses either kind and reports only the application trace name and
root/descendant classification, without exposing customer object paths or bodies.

Compiled Windows production composition applies the same already-declared volume
policy through applyCompiledRuntimeTracePolicy before this independent audit.
That correction is explicit and guarded against stripping source/dependencies or
accepting standalone copies. The audit still refuses any remaining or later
introduced private reference. See COMPILED_RUNTIME_TRACING_NOTES.md.

The two filesystem constructors now spell their public-root boundaries as explicit path.resolve calls. This preserves their runtime checks and all file operations while avoiding the production compiler's whole-project inference for the old array callback. This syntax improvement alone does not exclude private files: the native negative fixture still traces a private probe without the build policy.

## Emitted metadata and dependency aliases

assertNoRuntimeStorageTraces inspects bounded native .nft.json metadata and file paths without reading customer file bodies. Missing/malformed/redirected evidence and logical or resolved private-file references refuse. Normal generated cache/types/static/standalone trees remain outside this metadata walk; this is not a full release-artifact scanner.

Next can emit package aliases under .next/node_modules. A process-local capability captured before compilation permits only an exact generated alias location targeting an already-installed declared runtime dependency. The application package manifest and installed package manifest name/hash must remain unchanged. No caller object, other-project proof, arbitrary target, private target, cache redirect or unhashed alias is accepted. This capability checks package identity and manifest bytes, not all package bytes, lockfile integrity, transitive closure or platform compatibility. Those remain separate release requirements.

withLocalApplicationPreview captures this proof only in explicit production mode, audits native traces before server startup and repeats the same audit after the journey. The five existing build-manifest hashes must also remain stable. Development/API-only defaults are unchanged. See LOCAL_APPLICATION_PREVIEW_NOTES.md for isolation, cleanup and the maintained production command.

## Evidence, 2026-10-28

Both source and private consumer pass 131 focused cases across eight files, strict types and zero-warning touched lint. Failure cases retain all refusal boundaries above. Native Next 16.2.1 Turbopack fixtures first reproduce private/unrelated input tracing, then show zero private probes for publication storage with literal glob paths and ordinary blob storage with the build policy. Each fixture emits eight native traces; its compiler, source copy and dependency junction are removed.

The actual combined private app production/Chrome journey inspects 125 native traces with zero private input references and four captured package aliases: bullmq, ioredis, onnxruntime-node and sharp. Two synthetic accepted chat inputs cause four loopback fake-LLM calls, two exact original-debit reversals and no assistant message. Deliberately lost terminal WebSocket delivery recovers without repeat generation or charge. Build-manifest hashes remain stable, and the owned server, disposable database and source copy are removed.

The final production build still emits four warnings from existing brand configuration tracing, including one whole-project NFT warning. Brand/site/auth/age implementation is outside this storage change. Only the build-policy import/composition was added to each root config; removing that addition recovers the recorded original config bytes. Actual runtime packaging, model/native dependency closure and independent partner acceptance remain open. The inspected Chrome screenshots also show unfinished host header/footer integration with the chat layout; do not present them as finished visual acceptance.

Exact private evidence is recorded in docs/private-runtime-tracing-checkpoint-2026-10-28.json in the consumer. Synthetic fixtures use no owner/customer data or real providers. No applied migration/snapshot, owner server/database, moderation setting, commit, push or deployment changed.

## Repeated dependencies, December 21

Each audit validates every emitted trace and resolves its references relative
to that trace. Within one synchronous scan, up to 50,000 successfully checked
absolute paths are remembered. Missing paths are checked again. The next audit
starts empty, including after server shutdown. The build directory must remain
isolated during inspection. No path list is persisted.
