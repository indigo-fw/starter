# Private account archives

JSON export is unchanged. Authenticated self-export accepts explicit format=zip:
the same metadata followed by the named user.export.assets guard. Modules select
and authorize private sources; core never derives owners, paths, storage keys or
remote sources from a request. Staff target-account export remains JSON.

Contributors await assets.add sequentially. Entries require portable relative
ASCII names, declared size/SHA256 and an opened private byte stream. Limits are
200 MB per entry, 16 GB per spool and 100,000 entries including account.json and
manifest.json. Duplicate/reserved/traversing names and Windows devices refuse.
Budget failures reject the whole archive, without truncation. Larger accounts
need a future reviewed multi-part/job flow.

The bounded STORE ZIP writer uses ZIP64 directory/count records when necessary.
Format reference: [PKWARE APPNOTE](https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT).
The manifest binds every earlier entry's name/size/SHA256. Each exact opened body
must match before any archive bytes can reach the response. No source repair,
provider, billing, publication or source deletion occurs.

Temporary private directories/files use 0700/0600, reject public temporary roots
and are removed on EOF, cancellation, failure or expiry. Only the exact owned
file/directory is removed. Cleanup errors contain no private data or paths.
Request abort and the five-minute response deadline stop reads; an unreferenced
completed spool also expires after fifteen minutes. Timers do not pin the server.
Process-wide bounded admission permits one archive per subject and four active
subjects, retained until download cleanup.

The self route bypasses cached auth before export and after file verification.
Revoked, changed or banned sessions receive no ZIP. Responses are private/no-store
attachments with fixed UUID names and nosniff. A failed contributor never yields
successful partial output. Metadata snapshots remain module-local, as for JSON;
this is not a whole-app backup or restore/import facility. Current native package,
real volume and larger ZIP64 offset checks remain separate from unit/format tests.
