# Client authentication failures

The provider's query and mutation caches retain the default dashboard sign-in
redirect on UNAUTHORIZED. An operation with `meta: { handlesAuthError: true }`
explicitly owns its own sign-in or error presentation. The cache must not perform
a second navigation that races that caller and drops its validated return path.
Other metadata values do not opt in. FORBIDDEN and other errors are not sign-in
requests. Query auth retries and mutation retry defaults are unchanged.

The public character browser uses this option and keeps its existing localized,
fixed public return path. Backend authentication, ownership and billing admission
are unaffected. Callers adopting the option must actually handle UNAUTHORIZED;
otherwise an expired session can leave their view without a sign-in handoff.

The browser query client belongs to the settled account, session, organization
and access state (role, ban, impersonation, guest and verification status).
Changing any of them remounts the client and resets private socket channels.
A discarded client's late errors cannot redirect the current page. A current socket close with code 1008 or 4001 invalidates
the client and requests a fresh session. Network drops and stale sockets do
not clear the cache. Pending or failed session reads are not sign-outs.

## Request limits

An edge HTTP 429 can arrive as plain text before a tRPC stream exists.
The client retains the response status before parsing. Both that response
and a procedure TOO_MANY_REQUESTS stop the default immediate query retries.
The chat view offers a manual read after the wait. It never replays writes.

## Offline actions

Browser mutations default to a single immediate attempt, even if the browser
reports that it is offline. Failed actions stay failed on reconnect. An inactive
settled mutation is eligible for immediate collection. Callers still need their
own draft recovery, receipts and server authorization. These defaults cannot
cancel a request already sent or rule out an accepted write after a lost response.
