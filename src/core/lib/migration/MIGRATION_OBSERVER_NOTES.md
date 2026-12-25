# Optional migration stage observation

The observer is off by default and has no environment activation, route, network,
configuration or data reader. Trusted process code may install one receiver. Emit
only static bounded labels, an ephemeral UUID span and enter/leave kind. Never
pass customer text, SQL, arguments, paths or row objects as a label.

Pair beginMigrationObservation with ordinary synchronous try/finally. It does not
wrap or await an operation, so return/promise identity, transaction order and the
original exception remain the caller's. Receiver exceptions and accidental promise
rejections cannot replace those outcomes. A receiver should be synchronous and
must apply its own numeric-only record limits, error/truncation checks and private
output boundary. Observation is not ownership, input validation or write authority.

Installation/disposal is owner-qualified, including replacement with the same
original callback. A stale span never reaches a replacement. Unexpected accessors
are not invoked. Per-bundle recursion is suppressed. The process-global symbol
allows a reviewed diagnostic preload to observe a compiled bundle without loading
source files or accepting a callback path. It is trusted in-process instrumentation,
not a boundary against arbitrary privileged server code.

Contract tests cover disabled operation, receiver failure, disposal, replacement,
recursion and native PostgreSQL cursor cleanup. Applications consume these bytes
and add their own static scope markers. Their captured diagnostic artifacts need
separate qualification. No memory acceptance can be inferred from stage data or
from successful observer contract tests.
