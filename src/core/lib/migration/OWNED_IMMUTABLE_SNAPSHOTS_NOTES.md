# Owned immutable migration snapshots

createOwnedImmutableSnapshots is an opt-in weak identity registry for trusted
loaders. Fully validate the graph first, then pass an exclusively owned result
to retainOwned. It inspects all reachable JSON nodes before freezing anything,
seals every accepted node, and records that exact object under its bounded
context. A lookalike, separately frozen object, other registry or other context
does not match. Weak keys do not extend the graph's lifetime.

The helper supplies no schema validation, source authentication, current database
proof, scope admission or write authority. Applications may reuse their own prior
validation only while this exact sealed graph and context match. Fresh database
reads, archive authentication, ownership, privacy, collision and before-image
checks remain the application's responsibility. Keep ordinary validators intact
for all other inputs and unsupported graph shapes.

Only finite JSON primitives, dense ordinary arrays, and plain or null-prototype
objects with enumerable data fields qualify. Accessors, callbacks, proxies,
symbols, hidden fields, sparse/augmented arrays, exotic objects, cycles and
over-budget graphs remain unregistered without partial freezing or invocation.
Defaults cap traversal at 500,000 objects, 10,000,000 properties and depth 128;
callers can only lower them. Prototype serializers or replacing JSON.stringify
disable matching without invoking the replacement. This does
not replace an application's existing row or encoded-byte ceilings.

Exclusively owned means nested objects must not belong to another caller. This
helper does not clone or detach aliases. Do not call it on arbitrary customer
objects or unowned validation outputs. A loader can safely seal data freshly
decoded from its private file or database client. Retain no strong graph cache,
serialize no trust token and never infer database authority from frozen data.
