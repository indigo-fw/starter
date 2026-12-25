# Optional activity registration

The core-owned `activity.record` hook is a server-side, best-effort signal for
activity contributions. Its payload type lives with the always-present hook
registry so removing the optional feed never breaks an emitter's typecheck.
It is not an authorization guard or a durable financial/audit journal.

The activity deps scaffold calls `registerActivityHooks()` during ordinary
module initialization. The stable `core-activity.record` name replaces an older
registration across server/Next bundles rather than duplicating persistence.
The handler uses the existing `recordActivity` service and its error logging.
With no activity module installed the signal has no subscriber and is a no-op.

The comments deps scaffold emits created/deleted target references through this
hook. It does not import the activity module, dynamically or statically. The
former computed import could be omitted by webpack, silently losing activity in
a production build. New installs and existing-consumer updates must include both
deps scaffolds and the shared hook type. Comment bodies are not copied, creation
keeps the existing public flag and deletion keeps the existing private default.
Other direct callers of `recordActivity` remain compatible.

Both comments and activity deps use their own fixed process-wide symbol. The
custom server can initialize them before Next imports a separate copy of their
module; module-local storage would then leave route callbacks unconfigured.
Separate-module regressions cover configuration replacement, missing initialization
and preserved organization authorization failure. This is process-local sharing,
not an authorization cache or cross-deployment registry.

Unit coverage exercises no-subscriber behavior, failure isolation, exact comment
payloads, repeated named initialization, stale disposer safety and actual service
insert values/error reporting. Production/native integration remains a separate
acceptance gate until the compiled application persists an actual comment event.
