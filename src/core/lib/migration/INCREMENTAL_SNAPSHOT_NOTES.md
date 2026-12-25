# Incremental canonical snapshot digests

`incrementalStagedSnapshotDigest` is an additive alternative to
`stagedSnapshotDigest` for complete JSON-data graphs. It emits the same canonical
JSON tokens into SHA256 in approximately 64 KiB fragments, without assembling a
second complete canonical string or cloning every ordinary object for sorting.
The original encoder and retained JSON format stay unchanged.

Array order, numeric object-key enumeration, lexical ordinary keys, string/number
distinctions, negative zero, escaping, lone surrogates and UTF8 byte bounds match
the existing encoder. The maximum remains 256 MiB and defaults to 128 MiB.
A large scalar may exceed one fragment; it still counts against the complete
bound. The function neither writes evidence nor grants migration authority.

The fast path only reads own data descriptors on non-proxy plain objects and
dense arrays. It never invokes getters or toJSON. Proxies, callbacks, sparse
arrays, exotic objects, cycles and nesting beyond 128 use the original encoder.
An over-budget prefix also falls back so later callbacks retain their existing
evaluation and error behavior. Fallback discards the partial hash and uses the
original complete byte check. Unsupported input is never silently omitted.

Tests compare exact old digests and exact-bound refusals, deterministic nested
vectors, repeated references, cross-realm arrays, native serializers, callback
counts/keys/order, invalid inputs and a complete multi-fragment synthetic graph.
Application native/compiled workload qualification is separate from these API
proofs. Adopt explicitly and include the new implementation in retained policy
inputs; never rewrite a historical contract or artifact to admit a new writer.
