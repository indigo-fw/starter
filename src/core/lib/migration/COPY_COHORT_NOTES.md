# Complete COPY selection cohorts

`planPostgresCopyCohorts` partitions ordered complete selection measurements into
consecutive cohorts under the existing COPY group ceilings: 64 units, 500,000
selected memberships and 128 MiB of selected JSON row bytes. Callers may lower
these limits. An individually oversized unit refuses the whole plan; it is never
truncated, omitted or split. Input is bounded to 4,096 unique named units.

All three dimensions participate independently. Two populated 45,000-message
histories can fit the membership limit while exceeding the byte limit because
their complete projections include native rows, profiles and permanent claims.
The observed synthetic selections each use 135,018 memberships and 75,789,078
bytes, so their 151,578,156-byte sum needs two cohorts under the unchanged limit.
Count messages alone is insufficient for planning.

The helper has no I/O or authority. The caller must obtain complete authenticated
measurements, count duplicated shared-row memberships and retain exact plan/archive
bindings. A measurement, estimate or partition does not prove current ownership,
source freeze, target exclusion or write approval. Each executing reader/writer
still performs its ordinary complete resource, authentication and transaction
checks. Planning never raises a runtime limit or resumes a journal automatically.

The result retains input order and is detached/frozen. It optimizes consecutive
packing only, without reordering operations or promising an optimal bin packing.
