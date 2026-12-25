# Incremental native JSON measurements

`incrementalJsonByteLength` returns the compact native
`Buffer.byteLength(JSON.stringify(value))` result. For inert JSON graphs it counts
escaped scalar/key bytes and separators without assembling a complete string.
It preserves numeric key enumeration, Unicode, lone surrogates, array order and
repeated references. A single large scalar still uses native escaping.

`incrementalJsonSnapshotDigest` preserves the existing
`incrementalStagedSnapshotDigest(JSON.parse(JSON.stringify(value)), maximum)`
fingerprint. Only inert JSON inside a valid digest byte bound skips the copy.
Over-bound/invalid-bound paths retain native normalization, so ignored array
map/species hooks cannot become observable through a canonical encoder fallback.
Canonical encoding,
hashes, byte ceilings, retained snapshot formats and authority remain unchanged.

The inert path reads own data descriptors of plain objects and dense arrays, never
getters or serializers. Proxy, sparse, deep, cyclic, callback-bearing and exotic
values use the original native calculation. Unsupported native JSON roots and
bigint retain their original errors. Fallback also preserves omission, nonfinite
numbers, Date/Buffer conversion and callback key/order/count behavior. Over-budget
inert prefixes fall back before invoking later callbacks. The fast-path budget
is at most 256 MiB and no larger than the reported native string limit; it is a
performance choice, never permission to raise a caller's acceptance bound.

These helpers do not validate ownership, authenticate inputs, persist evidence or
grant write authority. Adopt explicitly, bind their bytes in retained operator
policies and keep historical artifacts unchanged. Isolated resource observations
do not qualify a compiled migration or its process/deadline behavior.
