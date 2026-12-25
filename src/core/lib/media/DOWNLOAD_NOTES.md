# Public media download boundary

## Contract

The server/worker helper downloadPublicMedia accepts HTTPS provider output URLs on port443, with no embedded credentials. It validates every DNS answer and connects directly to one approved numeric address. The original hostname remains the TLS certificate identity, SNI (for names) and Host header. Redirects repeat URL and DNS validation, with at most three followed redirects. Each hop uses a new connection; no cookies, authorization, referrer or arbitrary caller headers are forwarded.

Private, loopback, link-local, multicast, reserved, documentation and selected protocol-special ranges are rejected. IPv6 accepts only global unicast 2000::/3 minus special ranges. IPv4-mapped, NAT64, scoped and 6to4 forms are rejected. This deliberately rejects some globally reachable protocol-anycast exceptions within 192.0.0.0/24 and 2001::/23. It is a conservative media-origin policy, not a universal IP reachability classifier. The IANA registries were reviewed on 2026-10-21; maintain the policy as assignments change.

The caller supplies a byte budget from1 byte through200MiB. One total deadline covers DNS, redirects and body transfer (default30seconds, maximum60seconds). Caller cancellation uses the same abort path. Only complete, nonempty status200 bodies are accepted; declared and observed sizes must agree. Compressed transfers are rejected to avoid a second decompression budget. Small chunks are coalesced to bound allocation metadata. The result is buffered, including a final copy, so the byte limit is not a process-memory cap; worker concurrency and per-kind limits remain mandatory.

The returned contentType is untrusted metadata. Callers must inspect/decode bytes, restrict supported formats, remove unsafe metadata as appropriate and store privately before publishing an authenticated asset reference. This helper is not a media validator or an authorization check. It is not yet connected to core-chat generation. Do not replace existing provider fetches with it without handling mock/data input separately and testing retries against the durable result journal.

## Runtime and limits

This module imports Node networking APIs and rejects browser execution. It is directly importable by Bun workers, with no Next-only marker dependency. It never accepts a configurable proxy, custom TLS settings or extra headers. Errors omit signed URLs and DNS/TLS details. Operators still need deployment egress restrictions and concurrency budgets. An operating-system DNS lookup cannot be cancelled by this implementation; its result is ignored after the bounded caller deadline, and no HTTP connection starts from it.

Verification uses synthetic DNS and HTTP streams: blocked destinations and rebinding, redirect bounds, direct-IP connection options, original-host certificate callback, byte/deadline limits, truncated/compressed bodies, tiny chunks, caller cancellation and redacted errors. A hermetic real Bun child imports the worker module and checks representative IPv4/IPv6 BlockList behavior. These are not real provider or TLS-handshake integration tests. Provider compatibility and actual runtime TLS delivery remain integration gates; do not enable imported data based on these tests.

## Primary references

- [Node HTTPS request options](https://nodejs.org/api/https.html#httpsrequestoptions-callback)
- [Node TLS hostname verification](https://nodejs.org/api/tls.html#tlscheckserveridentityhostname-cert)
- [IANA IPv4 special-purpose registry](https://www.iana.org/assignments/iana-ipv4-special-registry)
- [IANA IPv6 special-purpose registry](https://www.iana.org/assignments/iana-ipv6-special-registry)
