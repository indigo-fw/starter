# Reviewed additive table preparation

prepareSchemaAddition compares actual version7 PostgreSQL ORM snapshots before asking Drizzle to generate SQL. Every existing table and all non-table objects must remain exact. The caller declares the complete new public table set. Generated commands must create only those tables, their indexes and their constraints, after their creation. This is a source-diff guard, not an SQL sandbox for untrusted input.

The deterministic content-derived UUIDv8 makes repeated preparation produce the same snapshot, SQL and digest despite Drizzle's random temporary snapshot ID. Inputs remain unchanged. No environment, database, filesystem, active journal or module configuration is accessed. This does not prove the live database matches history, apply owned invariants or make an application ready.

Keep staged artifacts outside active drizzle history. A product-specific wrapper must bind source/configuration and exact history hashes, verify that its current schema equals its base snapshot, refuse output overwrite and revalidate every receipt before eventual promotion. Existing migrations and snapshots remain immutable. Test both normal-history upgrades and owned invariant readiness against disposable local PostgreSQL before enabling a module variant.
