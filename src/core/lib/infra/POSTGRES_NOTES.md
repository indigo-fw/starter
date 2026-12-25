# PostgreSQL UTC contract

## Reserved connection transactions, 2026-11-05

The installed Postgres.js reserved handle supports queries and release, but has no
runtime `begin` method despite the driver's broad TypeScript interface. Do not
call `reserved.begin`. An operator holding a session advisory lock across durable
batches can reserve one pool connection for that lease and run each transaction
through the pool's real `begin` method on a second connection. Such a dedicated
pool needs at least two slots. Keep the reservation until the whole operation ends,
release it in `finally`, and recheck its backend/lock identity before writes.
Completed replay and verification should use one consistent read-only transaction.
This ownership pattern is separate from a caller's borrowed database transaction;
never commit, release or replace a transaction supplied by another operation.

## UTC initialization

Indigo stores timestamps without a time zone as UTC. Construct application, worker,
maintenance and migration clients with `createPostgresClient` from `infra/postgres.ts`.
It applies native startup parameters to every physical pool connection, including
replacement connections, without a separate `SET` query. `utcPostgresUrl` also
normalizes case variants of the URI timezone parameter because Postgres.js URI
settings take precedence over connection options. Pool sizing, transport, schema
search paths, custom codecs and unrelated URI options remain unchanged.

A UTC session alone is insufficient: the native Postgres.js decoder for PostgreSQL
OID 1114 parses zone-less timestamps in the JavaScript process timezone. The shared
factory installs a UTC decoder for that OID. Raw Date writes still use ISO timestamps;
raw string writes retain their original precision. Explicit caller codecs override
the default. Drizzle installs its own transparent driver codecs and maps typed
columns using its UTC convention; constructing Drizzle with this client preserves
that behavior. Code using raw SQL through a Drizzle-owned driver must retain its
existing string/typed-column expectations.

## Compatibility and verification, 2026-10-22

The failure was reproduced with a Europe/Budapest server default: SQL `now()` stored
a wall-clock timestamp two hours ahead of JavaScript UTC. A second regression test
caught the raw driver's process-zone decoding even after the session was fixed.
The real disposable PostgreSQL suite passes 562 cases, including two independent
physical pool sessions, conflicting startup settings, DST boundaries, custom codecs,
raw and mapped writes, subscription access and failed database connection handling.
The constructor boundary test covers production src/ and scripts/; private projects
must cover their additional tooling directories too.

This change neither rewrites historical timestamps nor changes PostgreSQL server,
database or role defaults. Existing mixed historical data needs a separate evidence
based audit; subtracting a blanket offset would corrupt correct UTC rows. User time
zones and reward-calendar local-day policies remain separate product decisions.
Every API and worker process needs a restart when this code is installed: a cached
existing pool retains its old configuration until it closes. Local development
restarts do not authorize production rollout.

References: [Postgres.js](https://github.com/porsager/postgres),
[PostgreSQL date/time types](https://www.postgresql.org/docs/current/datatype-datetime.html),
[client connection settings](https://www.postgresql.org/docs/17/runtime-config-client.html).

## Driver type compatibility

An isolated private profile exposed an incompatibility when an internal UTC codec
was registered as a new named custom type: it changed Sql's generic typed-helper
surface, which Drizzle and transaction callbacks rejected. The factory now preserves
the original driver generic and installs the default UTC codec through the declared
client.options.parsers/serializers maps before any query, as Drizzle does for its
own codecs. Explicit caller codecs still take precedence. No cast or compiler-rule
relaxation is used. Cold upstream/private typechecks, physically isolated free and
private chat-all source profiles, and both complete database reruns pass.
