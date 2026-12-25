# Account security

## Installing the free module

Select core-mfa in the module list and sync. Check the generated database plan and server initializer, then run migrations before the application starts. The module uses Better Auth, @better-auth/utils, @simplewebauthn/browser, @simplewebauthn/server and qrcode.react. The server initializer checks the host's actual Better Auth configuration. It refuses to start with a missing or competing handler, a cookie session cache, the framework fallback secret or a secret under 32 bytes. The host supplies the following integration.

1. Install accountSecurity from lib/account-security.ts as a guard plugin in src/config/auth-options.ts and leave sessionPlugins empty there, since it answers the session endpoint itself. It uses the site registry, the reset pages of src/config/routes.ts and translated mails to the owner. For other hosts or notices install mfaPlugin instead: give it a database, a trusted configured host-to-origin resolver and a non-throwing security notice callback. Disable cookie session caching. Keep one stable server secret of at least 32 bytes across processes. Plan key rotation before changing it, since it protects the authenticator and all proof digests.
2. Mount Security on a standalone page without trackers. Use the navigation helper to route sign-ins through this page. Never supply an untrusted callback URL. Serve over HTTPS with the exact configured host and preserve the original origin through the proxy.
3. Check auth.api.getSession on protected HTTP and socket operations. Use requireRecentSession for sensitive mutations and allowsAutomation for bearer access. Do not rely on a cookie, a successful primary login response or a cached session object as proof of access. Keep the module initializer with every server process.
4. Send notices only to the verified account owner and never include credentials. Monitor failures separately. After a successful mutation the module waits at most three seconds for each notice. A rejected or stalled callback logs only the action and preserves the response. The host still owns delivery, timeouts and retry policy. Test the real sign-in and recovery routes before enabling a host.

Password-enabled hosts use the Indigo Drizzle adapter with authDatabaseWithEffects and transactions enabled, database-backed verification identifiers and revokeSessionsOnPasswordReset. Pass the exact local public and dashboard reset form paths in resetPaths if they differ from /reset-password and /dashboard/reset-password. Both issuance and the emailed callback check those paths. Use the same-origin Better Auth browser client on both forgot-password forms so requests pass through the host's HTTP throttles. The reset endpoint locks the account fence and owner, rechecks the unexpired proof and migration hold, then runs the native password handler inside that transaction. A successful reset retires other pending reset links, all sessions and remembered grants. It keeps existing factors and never releases a migration hold. Use afterAuthCommit for mail callbacks. The request endpoint locks and rechecks the email owner before issuing a link. An ineligible or absent owner gets the generic acknowledgement with no mail. The second migration retires pending reset links on credential changes, email changes, role changes, review changes and factor revocation. Keep other verification types intact.

## Rules

Role policy requires staff enrollment. Customers opt in. Guests cannot set factors. Banned, erased and unclassified owners are refused. Imported owners require an explicit disposition. A staged UUIDv5 with no lifecycle provenance is treated as imported. Hold never grants access. A changed import decision revokes sessions as well as factor proofs. After review the account must sign in again. An unchanged decision preserves the current session. No legacy secrets are accepted.

Password or provider sign-in grants an unenrolled user five minutes to start and confirm enrollment for that session. A pending authenticator alone grants no access. Each six-digit code uses a 30-second step, with one step of clock tolerance and an increasing last accepted step. The account shares ten attempts per fifteen minutes across verification, recovery and enrollment proofs, including successful proofs.

A verified session lasts at most 24 hours for staff and 12 hours for customers, subject to the primary session. Customer security changes require verification within five minutes. Sensitive staff actions use the fixed staff verification window. Optional browser trust is limited to ten devices for 30 days each. Browser trust alone never authorizes sensitive operations.

When the deployment also enables site handoff, the destination checks the new session independently. It accepts a customer without factors and routes an enrolled account to the local security page. A remembered browser on the destination can satisfy the normal status check there. The originating proof never travels in the code. A challenged destination records its first membership only through a later authenticated request. Held, recovering and ineligible accounts cannot receive a handoff session.

Passkeys are a second factor after primary sign-in. Registration needs recent verification. Require local user verification, exact origin and RP, session and purpose, and a single-use challenge. Allow ten passkeys per account. Keep private keys on the device.

An owner moving to a new authenticator must have verified within the last five minutes, including staff. The existing factor stays valid until the replacement code is confirmed. Cancel setup deletes only that browser session's exact pending key. A stale tab cannot cancel a newer setup. The secret expires with the original five-minute proof. A new proof invalidates pending enrollment on that session. An unconfirmed key grants no access.

Recovery consumes a single code, removes passkeys and locks the account until replacement. Only the replacing session can finish during its five-minute window. Start again with another unused code if that window expires. Confirmation replaces passkeys and issues ten new codes. Recovery, enrollment and disabling a factor end other primary sessions in the same transaction. Staff cannot disable protection. Removing a passkey, changing a credential or role, forgetting devices and rotating codes revoke grants, challenges and remembered browsers.

The erasure hook clears security state under the blocked write fence. A successful security action prunes that owner's events older than 180 days. Test all failure paths against isolated data. Do not grant a bypass or edit the database to recover a customer account.

The named user.export hook returns enrollment status, the count of unexpired remembered browsers, passkey labels with sites and creation dates, and daily UTC counts for recognized security events over the last 180 days. Never include a credential ID, proof, digest, factor secret, session grant, challenge, or internal hold. The self-service download requires a recent session and returns to settings for an explicit retry. Both JSON and media archives check the same authenticated browser again before release.

Session management lists up to 50 live sessions, current browser first. Single and bulk revocation exclude the requesting session. The router rechecks its owner, token, expiry and recent verification under the account write fence and owner lock. Use sign out to leave the current browser. Remembered browser trust does not authorize revocation or account deletion.

The daily maintenance worker also removes expired pending challenges, remembered browsers, primary and replacement grants older than five minutes, verified grants older than 24 hours and events older than 180 days. Each table is limited to 50 batches of 1,000 per run. Locked rows wait for a later run. Access checks always enforce their own shorter lifetimes. No imported disposition, credential, recovery code or proof counter is pruned by this job.

The security screen treats the proxy's HTTP 429 as a one-minute wait. The account proof limit has a separate 15-minute message. A failed initial read can be retried explicitly. Retry sends only a status request and never resubmits a code or a settings change.

After rotating recovery codes, acknowledging the one-time list clears it and checks the session again. The current grant was revoked too. The screen requires verification before returning to settings. Successful security changes hide previous controls until the refreshed session is known.

The Next proxy charges the resolved client IP for three independent one-minute budgets of ten. Only GET get-session and POST mfa use the session and MFA budgets. All other auth operations share the credential budget. Password sign-in, requesting a reset and confirming a reset also use caps of five, three and five within that budget. Keep Better Auth's own rules enabled and aligned. Redis shares proxy counters across instances when available. During an outage each process enforces its own local limits. Leave the PostgreSQL account proof limit in place independently.

The security view drops pending status and mutation results after pagehide or unmount. Returning from the browser cache requires a fresh page. The view never forwards typed digits to unrelated actions, including passkey requests. Keep the 429 request warning distinct from the 15 minute account proof limit. Long translated words must wrap on narrow screens.

Explain removal of passkeys and other sessions before starting recovery. Disable, rotation and passkey removal each have their own confirmation text alongside the remembered-access warning. Identify the selected key by its user-facing label only. Cancel must send no mutation.

The security form sends the session ID returned by status as a browserId precondition
on changes, both passkey steps and the immediate refresh. It is the public session
identifier, never a token. The signed cookie remains authoritative. A mismatched
or missing precondition stops the operation before proof attempts or writes.
Only the initial status request may omit browserId. Direct clients must read status
and retain its browserId through both steps of enrollment or verification. Never
retry a failed proof automatically with a different browserId. Sign-in failures
clear the form and any displayed setup secret.
