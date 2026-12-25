# Bounded staged PostgreSQL reads

`readPostgresStagedRows` reads one complete trusted selection in a borrowed UTC
repeatable-read or serializable transaction. Its native SQL cursor evaluates the
predicate once, keeps the caller's explicit ordering and fetches at most 500 rows
per page. Each page is projected before the next fetch. This avoids retaining an
entire raw query result alongside its converted graph. It still retains the full
projected result: it is not a streaming graph planner or a conversation splitter.

Identifiers, row count and compact projected JSON bytes are constrained. The
cursor selects maximumRows plus one so overflow refuses rather than truncates.
Empty arrays and separators count toward bytes. The projection is trusted SQL
against alias r; the synchronous projector is trusted application code, never a
customer callback or loaded file. Counting after projection avoids imposing a new
raw JSON encoding limit when canonicalization legitimately shrinks input.

The cursor closes after success, overflow, malformed rows, projection errors or
fetch failures. Close failure also fails the operation. A root client, weaker
isolation or non-UTC session refuses. The helper writes no table rows and does not
validate ownership, authenticate evidence, acquire graph locks or grant apply
authority. Callers retain their complete graph/schema/byte checks and existing
transaction, ownership, privacy, reservation and receipt protocols.

Five new focused cases and nineteen adjacent
JSON/selection cases pass, with strict type checking, touched lint and formatting.
Three native read cases and three adjacent comparison cases pass with complete
native-codec equivalence, actual cursor cleanup after refusals and borrowed
transaction enforcement. The owned fixture installs 99 ORM and 28 owned versions,
stops its cluster and releases its lease. Application and compiled memory
acceptance remain separate. Do not infer a resource improvement from these checks.
Existing history artifacts, policies and acceptance limits remain unchanged.
