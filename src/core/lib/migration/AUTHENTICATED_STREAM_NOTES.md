# Bounded authenticated byte streams

`sealAuthenticatedStream` encrypts an asynchronous byte producer into a caller-owned
binary writable using AES-256-GCM, a fresh IV and explicit context. It hashes and
counts complete plaintext and ciphertext streams, waits for pipeline completion,
then returns a frozen scalar manifest. It opens no files, configuration, database,
URL or process and cannot grant migration or publication authority.

The caller declares a positive total bound up to 16 GiB. Individual chunks cannot
exceed 2 MiB. Chunks are copied before pipeline buffering because asynchronous
producers can reuse their buffers. Node stream backpressure bounds queued work;
the helper does not collect the archive. Empty input, malformed bytes, exhausted
budgets, producer/sink errors and abort signals refuse without a partial manifest.
Pipeline failures close the producer and output. Invalid contracts refuse before
consuming the producer. Genuine Uint8Array views from other realms are accepted.

The key is copied before asynchronous work and that internal copy is cleared on
exit; the caller's key is never modified. This does not promise erasure of runtime
crypto state, strings or garbage-collected objects. A failed output may contain
partial ciphertext, which the caller must preserve or remove under its own rules.

The caller owns path/symlink policy, exclusive file creation, flush/durability,
independent on-disk hash verification, separate key custody, producer process exit
and independent manifest trust. Pipeline completion alone cannot prove durable
storage or that an external producer exited successfully. This helper is distinct
from bounded authenticated JSON and does not change any existing wire encoding,
archive decoder, historical migration bytes or receipt policy.
