# Billing startup across server bundles

The real browser token-balance query exposed an unset dependency object even after
startup registration. The custom Bun server, Next.js instrumentation and route/HMR
bundles can evaluate distinct copies of one source module in the same process.
Module-local subscription/payment dependency variables, plan resolvers and billing
mode/pack configuration therefore lost the startup value. A duplicated billing
mode module could silently use its subscription-only default.

These fixed-size registries now use distinct typed process-global slots, like
the chat dependency registry. Setters replace the current startup value; getters
read the same deployment configuration from any bundle. Missing required wiring
still fails with INTERNAL_SERVER_ERROR. The billing mode's documented default and
clearBillingConfig reset remain unchanged across copies. There is no module/user
map, persistent cache, secret export, DB change or remote call.

One deployment configuration belongs to one process. Separate partner deployments
still require separate processes/databases/secrets; this does not share configuration
between processes or tenants. Organization ownership and feature/financial gates
are unchanged. Do not register customer-selected wiring during requests.

The chat moderation/pricing configuration had the same module-local pattern. A fifth
regression reproduced losing its configured keyword list. It now follows the same
process-global rule, including explicit reset to defaults through setChatConfig({}).

The hermetic billing-runtime test loads physically distinct source copies in fresh
Bun processes with environment secrets excluded. It reproduced all five failures
before the correction and verifies shared setters/getters, pack reset, required
wiring failure and denied plan features. Actual local browser evidence and broader
checks belong in the consumer implementation log. No live billing was exercised.
