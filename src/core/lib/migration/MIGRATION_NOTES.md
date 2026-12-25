# Numeric snapshot checkpoints

readNumericSnapshotCheckpoint validates a positive numeric source-ID snapshot and
its atomic prefix checkpoint without I/O. Identity consists of a UUID namespace,
maximum source ID, row count and SHA-256 fingerprint. The caller supplies a reviewed
maximum record count. IDs stay canonical strings; driver bigint and safe number
values normalize losslessly. Counts stay safe bounded integers. Malformed,
noncanonical, overflowing or inconsistent counters and another baseline fail.

Completed checkpoints must cover the full snapshot. A full prefix with completed
false remains valid so a runner interrupted before the final marker can verify the
prefix and finish. The caller must also count/verify the actual source prefix before
writing new rows: numeric ID gaps mean cursor and processed count alone cannot
prove that relationship. Data and checkpoint updates belong in one transaction.

The helper grants no permissions, reads no secrets, resumes no job and repairs no
metadata. The runner owns source/target scope, read-only source snapshots, advisory
locking, privacy exclusions, idempotent target comparison and explicit reconciliation
for changed source or target evidence. Never clear a checkpoint to hide divergence.

## Authenticated PostgreSQL predecessor selection

postgres-copy.ts provides lossless text COPY decoding and a streaming allowlisted
table selector. IDs stay strings, UTF-8/escaping and column counts are checked even
for omitted rows, required empty tables must appear, and duplicate/foreign tables
refuse. All byte/row/selection bounds are explicit. A failed parser cannot resume;
completed results and selected rows are frozen. Surrounding SQL is never executed.

PostgresCopyGroups routes each parsed row to zero or more of at most 64 named
selections. It retains required empty tables for every group, shares frozen row
objects and counts each group membership against one aggregate selected-row/byte
budget. Shared rows therefore cannot multiply the reviewed memory allowance.
Unknown/duplicate groups or malformed routing poison the entire parser. Caller
limits and registered group names are captured before decoding. This is a local
streaming parser, not a process-wide cache. Use it inside the same authenticated
decoder boundary below, then independently verify every selected predecessor
under its normal live transaction and ownership/privacy rules.

authenticated-postgres-archive.ts decrypts an explicitly pinned AES-256-GCM custom
archive through a hash-pinned native pg_restore with fixed data-only stdout arguments.
It opens no database and writes no plaintext file. Exact ciphertext/plaintext sizes
and hashes, complete authentication, native exit/stderr, selected-parser completion
and decoder bytes must agree. A selective decoder may finish before the archive tail;
every encrypted byte still authenticates. Deadline or parsing failure kills/reaps the
decoder and closes streams; key buffers are cleared. Defaults allow ten minutes for
the decode phase, with an explicit upper bound of one hour.

The caller owns canonical ignored operator paths, independent manifest trust, source
and target identities, selected-row semantics and write authorization. A parser or
selection callback must have no external side effects. Bounded provisional in-memory
evidence may be accumulated, but must not be exposed or used before authentication
resolves successfully. Its streaming rows are untrusted
until readAuthenticatedPostgresArchive resolves successfully. Do not expose selected
credentials or profiles in console output. This primitive grants no authority to
restore, change passwords, adopt a new baseline, bypass ownership or activate billing.
Full large-archive production throughput and Linux acceptance remain operator gates.

operator-files.ts provides the optional canonical Git-ignored path check for operator
workspaces. Existing evidence must be a regular file; new output must be absent.
Every ancestor and the nearest Git marker must remain unredirected. Git checks the
exact absolute path from that nearest repository root, so a long Windows backup
folder is not used as the Git process working directory. A nested repository cannot
borrow an outer repository's ignore decision. This checks filesystem privacy only;
it opens no evidence bytes, creates no Git repository and grants no write authority.

## Historical ownership claims

ownership-claims.ts accumulates explicitly bounded opaque composite-key hashes and
owner IDs without retaining raw provider subjects or credentials. It preserves all
owners of a conflicting key, never resolves conflicts, and freezes a deterministic
snapshot while releasing its working maps. Invalid input or a bound failure poisons
and discards the accumulator. Sealed snapshots cannot be extended. Key tuple boundaries
and case are exact; absence is not proof of ownership or deletion.

This primitive performs no I/O and supplies no authentication or write authorization.
The caller must authenticate its complete predecessor and protect the resulting
snapshot before using foreign claims as a refusal condition. Historical ownership can
remain relevant after a current row is erased: a missing current login must not permit
its former UUID or provider identity to move to another owner. Never log the owner
index or expose it as a public lookup service.

## Staged row reconciliation

staged-row-reconciliation.ts compares normalized before/native/after rows without
I/O. Missing source/native rows, unowned collisions, native edits and changed
immutable lineage remain holds. Explicit insert/update candidates are decisions,
not ownership, authentication or write authority. Callers own whole-graph scope,
privacy, source epochs, existing reservations, native activity and atomic replay.
stagedSnapshotDigest gives bounded canonical JSON fingerprints while preserving
array order and string/number distinctions; unsupported/undefined values refuse.
Incremental native JSON size/normalized-digest helpers preserve their original
native calculations while avoiding full strings/copies only for inert JSON. They
retain callback/conversion/error fallback and never change caller bounds. Read
INCREMENTAL_JSON_NOTES.md before adopting them in reviewed operator policy.

postgres-staged-selection.ts verifies an authenticated decoded predecessor against
the same borrowed repeatable-read/serializable UTC transaction. It compares every
current column and the complete selected multiset through PostgreSQL's own codecs,
retaining JSONB numeric text, JSON source text and timestamp precision. Unknown or
missing columns, added/deleted/duplicate rows, wrong scope bounds and root database
clients refuse. The caller supplies trusted SQL against alias r and must authenticate
the input archive separately. This helper neither restores SQL nor approves writes.

Large built-in selections normalize expected rows in at most 500-row/1 MiB
parameter pages, permitting an individually larger row under the original input
limit. A bounded canonical-text multiset retains duplicate counts; a transaction-
local read-only cursor compares every actual row without rebinding the complete
input. PostgreSQL computes the complete actual output size before returning text,
so a changed oversized target refuses without transferring its contents. Cursors
close on both match and mismatch, and close failure refuses the proof. Small
inputs, custom codecs and native normalization expanding beyond the retained
canonical budget use the original scalar EXCEPT ALL comparison. The original
128 MiB input, row/column bounds and borrowed UTC isolation requirements remain.

## Permanent entity reservations

entity-reservations.ts compares bounded minimal source/native/scope identities and
lineage hashes. Duplicate source keys, native aliases and malformed evidence refuse.
It distinguishes missing, exact and conflicting reservations, including formerly
reserved source records that disappeared. Retained reservations must survive graph
erasure; an absent row does not allow its UUID to move to another owner or scope.
The canonical digest binds both sets without transcripts or login credentials.
It now hashes through `incrementalStagedSnapshotDigest`, preserving the exact
existing sorted canonical bytes without retaining a complete canonical string.
The original input byte bound, identity validation, ordering and conflict checks
remain unchanged. Large-set compatibility tests compare with the original encoder.

This pure helper does not install storage, authenticate evidence, release holds or
authorize imports. Callers must preserve reservations durably, compare their
authenticated predecessor, enforce current privacy/ownership and commit any new
reservations in the same transaction as the authorized graph and replay receipt.

## Borrowed PostgreSQL staged reads

Optional stage observation is off by default. migration-observer.ts emits static
metadata only and preserves operation/promise identity and original errors. No
receiver is installed by migration setup or startup. Read MIGRATION_OBSERVER_NOTES.md;
observations never authenticate evidence or grant writes.

postgres-staged-read.ts selects a complete graph through one borrowed-transaction
cursor, projects pages before fetching more and refuses row/byte overflow or cursor
closure failure. It supplies no ownership or write authority. Read
POSTGRES_STAGED_READ_NOTES.md before adoption; native API and compiled memory
acceptance remain separate.

## Borrowed PostgreSQL staged writes

postgres-staged-write.ts writes a bounded UUID-primary-key batch as exact inserts
or updates, never upserts. It requires a borrowed UTC repeatable-read/serializable
write transaction with origin replication mode, known columns, consistent row
shape and a single-column primary key. Missing/duplicate rows and affected-key
drift refuse; the caller must roll back on every failure. Partial column lists
preserve native defaults and untouched fields. This is an internal migration
primitive, not ownership or write authority: the caller supplies authenticated
predecessors, graph locks, privacy checks and an atomic graph/claim/receipt commit.

JSON columns are cast directly from retained text. JSON source whitespace,
PostgreSQL JSONB numeric precision/scale, SQL NULL, JSON null and JSON string null
remain distinct. Native regression first reproduced JSON null collapsing through
jsonb_populate_record. Staged selection now compares JSONB through PostgreSQL text
codecs as well, preserving the SQL-null distinction; JSON columns retain source
text. These helpers never change historical SQL/receipts or restore a backup.

## Owned child sessions

child-session.ts supplies bounded sequential JSON-line request/reply framing over
an already owned child handle. It does not launch a process, choose executable
paths, validate business commands or authorize database work. Clients wait for
that same handle's actual close after refusal, timeout, kill or a stream error.
The server awaits an in-flight handler and its disposal before finishing. A PID,
timer, successful kill call or emitted error is never closure evidence. Keep the
outer journal lock until closure, and preserve uncertain committed work.

Frames have strict IDs and shapes, fatal UTF-8 validation and independent byte,
message, stderr and lifetime bounds. Only one command may be in flight. Handler
errors are redacted. Callers validate their complete fixed reviewed command set
and retain the ordinary authorization, transaction, ownership and replay checks.
There is no child selection, callback loading, source configuration or cache here.

Successful authenticated archive decoding also returns verifyUnchanged. It pins
its parsed input and key digest and rehashes the canonical caller-selected archive,
key and decoder bytes without executing the decoder again. It holds no key or
decoded rows. Callers still validate their own manifest and lifetime. This proves
evidence continuity only: live predecessor checks and write authority never follow
from unchanged files. It streams the entire ciphertext again; large archive I/O
remains a separate volume qualification. Never replace that read with file stats.

## Bounded authenticated JSON

authenticated-json.ts seals bounded canonical JSON with AES-256-GCM, a fresh IV
and explicit purpose/scope AAD. Context, tag, complete ciphertext/plaintext hashes
and lengths authenticate before JSON is returned. It has no filesystem, config,
database or provider access. Callers independently pin the manifest and protect
keys separately from ciphertext. Authentication does not grant write authority,
prove source ownership or authorize publication. Temporary byte buffers are cleared;
JavaScript strings and objects cannot be promised secure erasure.

stagedSnapshotJson exposes the same bounded canonical encoding used by
stagedSnapshotDigest, allowing encryption without a second canonicalization pass.
The existing fingerprint encoding remains unchanged.

operator-files.ts accepts the optional rootWorkspaceOnly restriction: evidence
must be below the nearest Git root's ignored .agent-tmp folder. A nested ignored
public/uploads workspace cannot satisfy that option. The default retains the
existing broader ignored-path semantics. Callers still enforce allowed project
roots, explicit manifest trust and exclusive file creation.

## Retained COPY strings

Single and grouped COPY selections copy retained field strings into independent
storage after checking the logical allowance. Otherwise a short selected substring
can retain an entire decoded SQL chunk, including omitted rows. Shared groups keep
one immutable copied row while still counting every membership's JSON bytes and
row count. Null, empty, escaped UTF-8 and raw scalar precision stay unchanged.
Routing callbacks receive transient rows; independently retained callback fields
need their own detached strings. Omitted rows are still fully parsed and validated.

The standalone Indigo tooling's testing/copy-retention-workload.ts exercises a
1 GiB synthetic stream containing small retained rows among 1 MiB omitted rows.
It checks exact values, immutable/shared rows, ordinary logical counts and an
explicit RSS budget. This is not a maximum selected-row, long-conversation,
authenticated archive or packaged-runtime qualification. Historical migration
files, manifests and accepted artifacts must not be rewritten for this change.


## Owned immutable graph validation

Trusted private loaders can fully validate and seal exclusively owned JSON graphs
with owned-immutable-snapshots.ts. Only the exact sealed identity and context
qualify for reuse; fresh objects and unsupported data still need ordinary full
validation. Fresh database, ownership and authenticated predecessor checks remain
mandatory. Read OWNED_IMMUTABLE_SNAPSHOTS_NOTES.md before adoption.
