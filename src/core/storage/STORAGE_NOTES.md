# Private blob storage

## Private files on S3, 2026-12-23

`getPrivateBlobStore()` in private-backend.ts returns the private store of the deployment. Use it
instead of constructing FilesystemPrivateBlobStore. `PRIVATE_STORAGE_BACKEND=s3` keeps private files in
the bucket of the `S3_*` settings, the default `filesystem` changes nothing. Existing installations
opt in: STORAGE_BACKEND alone never moves private files. Objects are named `private/<aa>/<sha256>`, carry no
public permission and are delivered only through the authorizing routes. Where a whole bucket is public,
as with a public R2 domain, only the unguessable name protects them. Use a separate bucket there.
Files saved on the disk before the change stay readable and are deleted with the same call.

`S3_PREFIX` puts everything this installation writes, public and private, in one folder of a shared
bucket. Stored paths do not contain it, so changing it hides the files written before. Two installations
with the same bucket and the same prefix delete each other's files. `S3_OBJECT_ACL=public-read`
is for services with a permission per object and applies to public files only.

readVerified hashes objects of up to 4 MB before it releases a byte. Larger ones rely on the size, the
entity tag and TLS, because each range of a clip would otherwise transfer the whole object.

A project whose files already are in the storage under other names registers
`setPrivateBlobLinks`: content key to path, size and entity tag. Linked files are read in place and
never copied. A replaced object is reported through `stale`. Deleting the last reference calls
`release`, and the project alone decides when its original goes.

## Verified file delivery, 2026-12-18

FilesystemPrivateBlobStore.readVerified accepts an authorized digest and size.
It hashes the opened file and checks each 256 KiB block again on the same
descriptor before releasing any part of that block. The 64-entry process cache
retains only block hashes for files of at least 4 MiB. Its key includes the
digest, device, inode, size and nanosecond modification and change timestamps.
A cache hit still verifies each block read. Corruption in an unread block on a
cache hit with unchanged metadata requires a separate complete audit.
The stream closes on completion, cancellation, abort or 30 seconds idle.
The initial scan checks its 30-second budget between filesystem reads.
The caller owns authorization, including any recheck before release.
The usual stat and read methods retain their prior cost and semantics.

## Explicit streaming integrity verification, 2026-11-05

`private-integrity.ts:verifyPrivateBlob` streams the complete private blob and verifies
its SHA256 key and exact byte count. Reviewed key/size are snapshotted before awaits.
Changed metadata, corrupt/truncated/overlong bytes, stream errors and stalled or
over-fragmented streams refuse without repair. Failure cancels/releases the reader;
failed backend cancellation cannot mask the integrity result. No full-file copy is
retained. Limits are 200 MiB, 65,536 chunks and a 30-second stream deadline, with an
explicit 1 through 120,000 ms override. The deadline starts after the backend opens
the blob; opening retains its existing storage contract.

This explicit audit/import helper leaves metadata stat and playback/range behavior
unchanged. It proves observed bytes, not future immunity from privileged replacement
or an independent mount identity. Callers still authorize reads, recheck native
ownership/receipts and retain durable claims. Core decides no customer, module or
migration rights and supplies no URL, repair, deletion or financial effect. Private
original/pool migration uses it before publication and on replay/verification.

## Contract, 2026-10-21

`private.ts` is a server-only, filesystem-backed primitive, separate from the public `StorageProvider`. It has no public URL method. Calling modules must authorize the user and asset before reading; possession of a SHA-256 key is not permission.

The default root is `.private-storage` under the process working directory. `PRIVATE_STORAGE_DIR` may select a separate private volume. API and workers in one deployment must share that volume; unrelated partner deployments must not. Keep custom paths outside source/build contexts and all web-server/CDN document roots. The helper rejects known `public` and `uploads` roots, including resolved aliases, but cannot inspect arbitrary reverse-proxy configuration. Operators must control filesystem directories: these checks are not a defense against a privileged local process swapping directories concurrently.

Writes snapshot the caller buffer, reject empty or over-200-MiB objects, compute a SHA-256 content key, write and sync a private temporary file, then atomically hard-link the completed file into place without replacing another writer. Concurrent identical writes verify the existing content. Interrupted transfers can retry this operation without creating another blob. Different assets can share a key: callers must retain references independently and prove no retained references remain before deletion.

File contents are synced before publication. This is not an atomic transaction with a database and does not claim directory durability across power loss. Process termination can leave staging files; an age/lease-aware scavenger and unreferenced-blob reconciliation are still needed. Do not delete arbitrary staging files while another worker is writing.

Reads reject invalid keys, escaping directory links and non-regular files. Inclusive byte ranges are checked against the opened file size. Delivery streams close their file handle on completion/cancellation; failed writes and inspections close handles and clean their temporary file. Existing files are content-verified on duplicate publication, not rehashed on every read. Filesystem corruption therefore needs separate integrity/reconciliation work.

The default storage directory is excluded from Git and Docker build context. The S3 adapter is described at the top. The public StorageProvider must never hold private files.

## Evidence and integration boundary

Synthetic local filesystem tests exercise concurrent publication, byte ranges, caller-buffer mutation, traversal and public-path rejection, corrupted existing content, injected write/sync/inspection/publication failures, cancelled delivery, shard/root symlink escapes and reopening the same volume. No customer media, network provider or database is involved.

Generated chat images and videos now call this helper. The owning core-chat module supplies validation, bounded downloads, journaling and authenticated delivery; see [core-chat media notes](../../core-chat/MEDIA_NOTES.md). The storage primitive itself does not authorize access or settle billing. New chat uploads now use this private storage too. Existing/imported public paths still need explicit migration.

Standalone-worker compatibility: Next.js callers import private.ts, which retains the server-only marker. Direct Bun workers import private-filesystem.ts instead, following Indigo's existing split-entry pattern. The implementation requires Node filesystem APIs and refuses instantiation when window exists. A hermetic real-Bun import test covers the worker entry separately from Vitest's Next marker alias. The new entry does not authorize reads or expose URLs; callers still enforce ownership.

## Durable publication claims, 2026-10-22

OwnedPrivateBlobStore is the tracked writer used by chat uploads and generated images/videos. It commits cms_private_blob_claims (owner, module scope, content key) before touching disk. The publication transaction holds the account write fence and a shared cross-process advisory-lock convention for that key until the disk operation completes. Account erasure therefore waits for active publication and prevents late writers. Duplicate content retains separate owner/scope claims. Resuming an older staged journal adopts its key before inspecting the file.

A failed write or lost acknowledgement deliberately retains its claim. This covers the gap before a chat asset or response journal commits, including conversation invalidation during normalization/storage. The claim is internal cleanup evidence, not a read entitlement or confirmation that bytes exist. There is no cascading account FK. Migration 0035 also guards direct claim insertion/update with the account-erasure trigger.

Retained-graph disposal remains pending. The orphan-claim disposer below takes the same private-blob/key advisory lock, accounts for every owner/scope claim and the caller-supplied older references, preserves shared files, and commits acknowledgement before removing cleanup evidence. The tracked writer rejects direct delete calls. Do not turn the claim table into an age-based garbage collector: failed publication may still have a retained response or asset. Interrupted temporary files and imports remain separate reconciliation work. This is one registry for one deployment's shared private volume, not a cross-database or multi-volume registry.

## Orphan claim disposal, 2026-10-22

releaseOwnedPrivateBlobClaims requires the committed account fence and checks each key under the same lock as publication. The caller must report owner references and any retained pre-tracking references in its module. Owner references keep a claim pending. Another owner/module claim or retained older reference preserves the bytes while releasing only this subject's claim. Otherwise deleteIfExists must acknowledge removal before the claim is deleted and committed. Storage or reference-query failure preserves the claim. If deletion succeeded but acknowledgement or database commit failed, retry accepts confirmed absence and then removes the retained claim. Concurrent retries recheck the claim under the lock.

Filesystem deleteIfExists checks the configured private root before accepting a missing file. A missing/unreadable root cannot masquerade as already deleted bytes. Operators must still supply the correct deployment volume: this does not verify a mount identity or detect a different, empty volume at the same configured path. Root and filesystem permission invariants from the original storage contract still apply.

The paged workflow skips pending keys without looping on them. A new publisher that reserves the same content while disposal runs waits on the key lock and writes its bytes after deletion, retaining its own claim. All runtime publishers must use the tracked writer before enabling this cleanup; drain older raw filesystem writers. New modules must retain claims and account for their pre-tracking references. Do not expose this trusted helper directly to clients or reuse it as a general age-based collector. Retained media graphs, public/imported files and temporary crash files remain separate work.

## Production tracing, 2026-10-28

Both private filesystem constructors preserve public-root validation through explicit path.resolve calls, avoiding broad compiler inference from an array callback. Runtime files also need explicit build exclusions and an emitted-metadata audit; syntax changes alone do not exclude private data. See scripts/indigo/PRIVATE_RUNTIME_TRACING_NOTES.md for the shared policy, verified dependency-alias boundaries, native negative/positive fixtures and remaining release limits. No runtime file authorization or durability checks were removed.

## Optional resource publication fences, 2026-10-29

createGuardedPrivateBlobStore is the explicit module-facing entry point for publication lifetime checks. The named export prevents a module paired with an older core from silently losing its guard through ignored constructor arguments. It accepts either a borrowed-transaction assertion or a fence with an optional resource advisory-lock callback. Core knows no module resource schema or namespace.

Both phases hold the account write fence and, when configured, the resource advisory lock followed by the private-blob key lock. The assertion runs before inserting the durable reservation and again after reservation commit, before filesystem put/stat. A closed resource cannot create a new reservation or republish bytes; a closure between phases leaves durable evidence for the owning module's reconciliation. Domain callbacks use plain reads under these locks and must not acquire higher-order character, media or ownership locks. Existing unguarded callers preserve their previous contract.

Reads still require explicit caller authorization; a publication fence grants no delivery permission. The owning module must close its resource durably, use the same resource/key lock convention, preserve foreign claims and retained references, and reconcile only its proven namespace. Failed put/stat retains its claim. There is no generic TTL or claim-force-delete API. Core account erasure continues through releaseOwnedPrivateBlobClaims, with the owning module supplying exact scopes and retained graph checks.

Native disposable PostgreSQL tests cover refusal before reservation, refusal between committed reservation and filesystem publication, and waiting on the actual cross-process blob lock before guard/claim insertion. Module-specific concurrent closure and scoped orphan cleanup remain paid module tests. This does not solve crash staging-file scavenging, imported/public storage migration or independent volume identity verification.
