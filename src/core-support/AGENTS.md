# core-support — AGENTS.md

AI-powered support chat widget + ticket system with escalation.

**Project owns:** Admin pages, `SupportChatWidgetWrapper`, account support pages, `config/deps/support-deps.ts`, `config/support-slots.tsx`.

## DI (`setSupportDeps()`)

`createTicketFromChat`, `resolveOrgId`, `sendNotification` / `sendOrgNotification`, `broadcastEvent`, `lookupUsers`, `callAI`, `enqueueTemplateEmail`, `getSupportEmail`.

## Wiring

1. Create `config/deps/support-deps.ts` → import in `server.ts`
2. Routers auto-registered via `indigo:sync`
3. Use `SupportChatWidget` in public layout
4. Override defaults via `setChatConfig()`
5. Email templates `support-ticket-new` / `-reply` (staff) and `-answer` (customer) install to `emails/en/`; names live in `@/server/jobs/email` `TEMPLATE_NAMES`. Set the staff inbox in admin → Settings → Company (`company.support_email`) — `getSupportEmail()` returning `null` disables staff emails only, in-app notifications still fire.
6. Project parts of the staff ticket page (message actions, extras below the thread, sidebar cards) go to `config/support-slots.tsx`, typed by `components/ticket-slots.ts`. Do not edit the page for them. A slot is display only: its procedures check role, assignment and ticket themselves

## Invariants

- Ticket events notify **staff** (users whose role grants `section.settings`), never the customer's org — org admins are usually the customer.
- Staff email defaults to one handoff per event. Install withSupportStaffAlerts after withSupportReads for a per-thread window, 60 minutes by default. Set staffEmailWindowMinutes to 0 for every reply. Claim inside the writing transaction, send after commit, reset only on a new human answer. Never suppress in-app history or customer responses. Mail outages must not fail the ticket mutation.
- Chat escalation (`supportChat.escalate`) sends the same `support-ticket-new` staff mail with an `[Escalated from support chat]` preview hint; it bypasses `create`'s 10/h cap on purpose (one ticket per session, gated by the chat flow) and the customer is resolved via `deps.lookupUsers`.
- Localized customer reply templates link to the protected ticket without repeating the message. Customer email goes out in `user.lang` (unknown → default locale) with a locale-prefixed `/account/support/<id>` link; staff links are locale-free `/dashboard/...`.
- Own-ticket procedures (`list`/`get`/`create`/`reply`/`close`) use `appealProcedure` so a banned user can contest the ban. Caps make that safe: `create` 10/hour per user (`rl:support:create:<userId>`, fail-open), banned → one open ticket, `reply` ≤ `UNANSWERED_REPLY_LIMIT` (8) customer messages since the last staff reply. All reject with `TOO_MANY_REQUESTS`. Create and feedback lock the account before the browser session. A new ban applies immediately. A prior appeal can still return its receipt without creating or notifying twice.

Structured intake helpers are opt-in and transaction-only. Register their matching source privacy hooks before exposing a bridge; preserve exact UUID/hash/site receipt recovery and the first-message display filter. Read lib/STRUCTURED_TICKET_NOTES.md before extending intake.


Declare structured intake persistence at support startup independently of bridge visibility. A bridge borrows a current source registration; its disposer must not remove durable privacy. Keep sources bounded and preserve account-fence/thread-cascade behavior. Read lib/STRUCTURED_TICKET_NOTES.md.

Ticket assignment requires the previous assignment (null for an unclaimed ticket). Only staff with current settings access may assign or receive a ticket. Exclude its owner, banned users, guests and accounts pending erasure from recipients. A reply rechecks the assigned recipient and falls back to eligible staff on a stale assignment.

Live chat is browser-only. For signed-in requests verify the session, active organization and unrestricted account against the database. Keep guest visitor checks and ticket appeals separate. Custom createTicketFromChat adapters must call authorize inside the ticket transaction after the owner write fence and before locking membership and chat.

Support chat ownership is fixed at creation. A visitor ID must match alongside the current account, or an anonymous session without a ticket. Never attach transcripts using an email address. Remount the widget when the account changes. Retire the view when the visitor ID changes, even during a request. Opening a chat takes the account write fence when signed in and a transaction lock for the owner and visitor before selecting or creating an active thread. The default adapter uses escalateSupportChat to lock the session and commit the ticket, transcript and link together. Only the original winner notifies staff.

Install withStaffDrafts(coreSupport) for one shared staff-only draft per existing ticket. Draft writes require the exact previous revision and never change ticket activity, notifications or member output. Only a human using adminReply may send. Lock the ticket before the draft and preserve authorship separately from the visible sender. Invalidate the admin view after delivery even when WebSocket is available.

Register native support privacy at startup alongside any structured bridges. Account export includes delivered form, escalated chat and signed-in widget history. Never include a device ID, draft, private metadata or an anonymous transcript found by email. During fenced erasure delete native threads and sessions by owner, clear assignments and remove the departing agent's unsent drafts and authorship links.

With humanOnly enabled, saving the first turn and offering a handoff share one transaction. The widget reads the result directly without waiting for WebSocket delivery. Ticket creation or anonymous email capture remains an explicit visitor action. Only a confirmed follow-up sets metadata.followUpConfirmed. Resume uses that flag without sending the email address. Identical retries succeed while open. A different address, a closed chat or a takeover cannot overwrite the confirmed request.

Resolve widget AI replies only for the newest user turn in an active, unlinked session. Unavailable providers offer human handoff without opening a ticket silently. Staff takeover, closure and ticket creation supersede late AI responses. After a ticket is linked both parties must continue there.

Install withSupportFiles(withStaffDrafts(coreSupport)) and the private file route together. A registered customer or active staff member can attach one file at send time. A saved staff draft contains text only. Never serve files from public uploads. Verify access on each download. Unclaimed uploads expire after one hour. Retain the ticket lock before the file claim and keep the message insertion, claim and ticket update atomic.

Install withSupportFollowUps after withSupportFiles to enable the shared staff follow-up queue. A ticket keeps its star through closure and reopening. The staff-only flag never changes the customer timeline, status, assignment or notifications. Removal requires the current revision. Deleting a ticket removes its flag. Do not copy a source flag without verifying the retained ticket and owner.

Install withSupportOutboundDrafts after withSupportFollowUps for new staff-initiated threads. It is on wherever its table is installed. INDIGO_SUPPORT_OUTBOUND_DRAFTS=false switches it off. Only an authenticated staff browser on a single site can review a verified native member's personal account by exact UUID. An unsent draft is private, has one revision per recipient and is never a ticket. Saving or discarding cannot send. An explicit human confirmation sends the exact saved revision to the inbox and mails it like any staff reply. The new source staff_outbound belongs to native privacy. Never import unreviewed historical drafts here.

Ticket detail always opens on the latest 50 messages. Re-authorize the parent per page, scope the anchor ID to that ticket and order by creation time and ID in SQL. Only the owner can use the appeal route. Staff use adminGet. Keep the structured intake marker private and allow full-thread copying only after all pages are loaded.

Staff detail, draft and reply procedures require a current staff browser session in the request database. Never send message bodies or attachments over the ticket channel. Invalidate the history on a ticket event and fetch again through the authorized route.

Staff ticket search accepts a subject, email, name or ticket ID through a browser-only POST. The optional legacyTicketKey adapter matches a numeric ID only with the configured legacy source. Never include queries in links, expose matched account fields or search private draft and message contents.

Install withSupportReads after withSupportOutboundDrafts to track only new ticket messages. Record the pending recipient in the writer transaction. Staff share one queue. Only a visible latest message or an explicit revision-bound inbox acknowledgment may consume matching markers. Require confirmation and a fresh staff session for the team inbox. Historical tools must prove the original unread state against the same sent message and verified owner before staging. Never mark an entire archive unread.

Live chat staff reads check the current browser session before and after the query. Mutations check again with a lock. Never expose the visitor credential or raw metadata. The email reply queue includes open, unticketed visitor requests until closure, even after an agent chats. This flag records intent only. It does not establish mailbox ownership or authorize disclosure of account information.

The native ticket adapter re-reads the ordered transcript after locking its parent and refuses empty or oversized histories. The pre-lock preview exists only for custom adapters. Never discard newer messages to fit the 200-message bound.

Support chat sockets signal changes only. Never publish transcript text, visitor secrets or ticket IDs. The widget uses refreshSession via POST to recheck the account and browser credential after an event, on focus and while visible. Keep device identifiers out of request URLs.

Install withSupportTopics after withSupportStaffAlerts for optional customer form categories. Keep topic, attachment and first message inside the ticket transaction. Replays must match the original topic including absence. Only staff with a current browser session can filter on topic. Topics classify requests only. They never authorize account deletion, moderation actions or refunds. Native exports include the category and deletion cascades from the ticket.

Customer ticket detail and files require both the owner and current organization. Use selectedMembership for account routes and lockMembership on writes in the same transaction. An absent selection follows the first membership in creation order with ID as the tie breaker. A stale selection never falls back. Preserve the separate staff desk and the owner-only file export across organizations. The HTTP attachment route verifies a live non-impersonated browser and active organization before decoding, again inside the upload transaction and before returning any bytes. Never hold a session lock across client upload or media processing.

Page live chat history by the earliest loaded message UUID with a session-scoped PostgreSQL boundary. Read visitor pages through refreshSession via POST. Keep replies, escalation and close controls on the latest page. Older history never changes the 200-message limit for creating a ticket.

For member live chat, check the account write fence before locking the chat, including on staff and automated replies. Filter blocked owners out of session reads and staff queues while account erasure runs. Never hold a database lock during a provider request.

Only AI chats idle for 24 hours qualify for automatic closure. A recent message, human takeover, linked ticket, confirmed email follow-up or pending account erasure must stop cleanup. Recheck activity after locking the chat.

Keep new support inbox notifications generic. Do not copy ticket subjects, message previews or visitor credentials into them. Live alerts may link to the chat UUID. Require an explicit click and a signed-in refreshSession POST from the original browser. Never start a chat on navigation or replace an unsent draft.

Key ticket lists, history, drafts and pending attachments by the current account and active organization. Send the displayed viewer on customer ticket reads, initial form submission and uploads. The server compares that scope with the request before processing it and independently enforces membership and ownership.

Bind all ticket mail to the committed ticket, message, organization and customer.
The installed adapter must forward the binding outside template variables.
Recheck the scoped site, current recipient, membership and message on each
delivery. Fail closed if settings cannot be read. A verified customer can
still receive appeal replies while banned. Keep ticket mail out of retained
job history and never log message bodies, recipients or transport errors.
