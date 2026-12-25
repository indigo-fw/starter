# Customer support submission retries

An unchanged submission on an open form reuses the same attempt UUID. Editing
and submitting starts a different attempt. The current form also saves only the
attempt UUID in tab storage under a server hash of the site, owner, browser and
selected and resolved organizations. Storage can be blocked. In that case only
the open form can retry. Older clients without requestId keep their prior behavior.

A new mount checks for a committed ticket under the same advisory lock as creation.
Only a matching form ticket and its original owned site-specific message count.
A missing ticket may still arrive. Offer a manual recheck or a new form, never
resend automatically. On access loss or a failed check suppress stale results.
The status read does not consume a create allowance, claim files or notify staff.
Current forms recheck the session inside the write, including before returning.
The inbox, new ticket and ticket detail use the ticket viewer for appeals with a
valid owner session. A change in restriction replaces the displayed form. Impersonation
and mismatched sessions remain excluded. Suspended members cannot use the widget,
live chat handoff, general unread badge or protected ticket feedback. Existing
server session checks and ticket caps apply to every appeal.

Every request checks the hourly cap and resolves the organization. While holding
the account write fence, serialize the attempt before the existing banned-user
cap and attachment claim. Return the existing ticket only for the same owner,
organization, site-specific first message, subject, body, priority and attachment.
Reusing a submitted attempt with different details fails. A matching retry can
recover a closed ticket ID but cannot reopen it or repeat staff notifications.
The regular ticket and message are the only receipt and follow normal erasure.
This cannot guarantee delivery of a notification interrupted after commit.

## Replies and status changes

New customer and operator replies use an attempt UUID while the reply box is open.
The ticket lock precedes a scoped replay check. The message holds a SHA-256 digest
of the attempt scope, exact content, file and requested transition. Ticket history
and account exports omit this internal value. File references remain available
to the existing private file reader. A matching retry can recover a sent reply
after closure or draft consumption without re-claiming its file, changing the
ticket status, sending another alert or consuming another unanswered slot.

Staff status updates require a current browser session and the status and newest
message seen on screen. Send and change status uses a single transaction. An
updated thread must be reviewed again. A new customer reply clears terminal
timestamps. Existing clients without an attempt UUID can still reply normally.

Customers can rate resolved or closed tickets. Both states stop new customer replies
and file uploads. Only an exact replay can succeed after closure. Closing and rating
require the observed status and latest message ID, checked under the ticket lock
inside the owner's write fence. A repeated close of the same last message is a no-op.
A submitted rating is final for that ticket. An identical retry is a no-op.
A changed rating or comment from a second tab conflicts. Customer replies send
the latest visible status and message. A matching receipt takes precedence over
that snapshot on retry. Only a confirmed conflict clears the attempt before
the customer can review and send the draft again.

The inbox and ticket detail use a fresh query key for each mount. Verify the
browser, selected organization and erasure state before and after customer
work inside a transaction. The existing authenticated MCP context remains
separate. It cannot check or submit a browser-bound form receipt.

Staff can reopen the ticket. An unsent customer draft remains available to copy
while the customer stays on that page.

## Live chat retries

The widget and staff desk send one request UUID per draft. An unchanged retry
within the same open composer reuses that UUID. Editing, confirming, switching
chats or reloading starts a new attempt. Older clients without request IDs still
work, without this guarantee. Lock the authorized chat first and check current
staff access or the visitor and owner. An exact match returns the existing ID,
including after closure. It never schedules a second AI answer, alert or socket
event. A different actor, chat, role, site or body cannot reuse the attempt.
Message metadata carries the internal digest and is excluded from responses and
exports. Retries do not recover an interrupted post-commit notification.

The staff desk also sends the displayed status, last message, linked ticket and
email request flag with replies and closure. Verify these under the chat lock.
A changed conversation requires review. A previously committed identical reply
can be acknowledged without writing even after the displayed state changes.
Older integrations omitting the displayed state do not receive this check.

## Reply recovery

The customer thread takes its browser key and per-ticket storage scope from a fresh history read. Reply, close and feedback check the submitted browser key in the transaction. Existing callers without a key keep their original contract. Browser replies seal a per-attempt stamp alongside the private reply receipt. Neither stamp is part of the visible message. Delivery lookup checks the persisted browser and locked ticket before using the same advisory lock as a send. No email, file, body or new message is produced by a lookup.

Only the random request UUID persists under a hashed tab key. The current composer can retry an unchanged draft. After a reload, failed checks can only retry the lookup. A missing reply can still arrive, so review the thread before starting another message. Read-only storage can show the check again after a full reload.

When the server returns TOO_MANY_REQUESTS, direct members to open tickets or
a later retry. Do not expose server text or discard a prior receipt. A retry
may encounter a limit even if the original write succeeded. Reply caps follow
the same rule and never imply delivery or failure.
