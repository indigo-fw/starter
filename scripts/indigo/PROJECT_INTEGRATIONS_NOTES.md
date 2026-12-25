# Project integrations

Keep customer-specific frontend and policy code in project directories. A module's
`projectFiles` list owns the scaffold it distributes; adding private customer files
to that shared list would create a customer-only framework fork.

Declare private integrations in an optional project-root `indigo.project.json`:

```json
{
  "formatVersion": 1,
  "integrations": [
    {
      "id": "customer-comment-policy",
      "requires": ["core-comments"],
      "projectFiles": ["config/customer-comment-policy.ts"]
    }
  ]
}
```

Paths are relative to `src/` and point to existing TypeScript project files under
app, components, config, lib, server, frontends or extensions. Include integration
tests when they import optional modules too. Each file has one private owner and
cannot also be an upstream scaffold. Declare every module imported by those files,
including required primitives; core foundation imports do not need a declaration.

Source validation checks literal imports, exports, dynamic imports, require calls
and type imports. An undeclared dependency fails the check. Paths, manifest size,
source size, duplicate identities and filesystem boundaries are validated before
use. These checks supplement compilation; they do not infer arbitrary computed
runtime dependencies or replace application authorization.

`indigo:sync` validates declarations before writing generated integration. A source
profile must already select all required modules before snapshot materialization.
Declarations cannot install modules or supply access to unavailable paid code.

Module removal refuses a dependency of a private integration before prompting,
editing config, regenerating, deleting files, changing Git or accessing a database.
It preserves custom files. First deliberately rework/remove the integration and its
references, update the declaration, then rerun ownership and profile checks. Never
remove a declaration merely to bypass an unresolved import.

Existing projects without this optional manifest keep their normal module workflow.
There is no runtime plugin installation, automatic frontend wiring or destructive
schema removal associated with a declaration.

Optional projectAssets entries declare private JSON/model/licence/document files as exact path, sha256 and byte count. Assets are confined to config, lib or extensions under src, allow only json/onnx/txt/md, and cannot claim code or public paths. Validation rejects missing files, symlinks, escapes, collisions, size drift and hash drift. Each asset is capped at 32 MiB and their aggregate at 64 MiB; code retains its separate 2 MiB/file and 16 MiB aggregate bounds. Existing declarations remain compatible. The integration's dependency/removal gate also protects its assets: an incomplete profile fails before copying anything. Asset declarations do not publish files, license a model, install a runtime dependency or grant paid-module access. Preserve the original licence and review runtime artifact tracing in the private consumer.
