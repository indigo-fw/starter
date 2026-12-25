# core-mfa

Free optional Indigo module for Better Auth. Read MFA_NOTES.md before editing enrollment, session policy, recovery, migration or client routing.

- lib/account-security.ts is the ready setup of a normal host. Keep other host rules, other notices and page placement in the project. Enforce access server-side, including non-HTTP clients.
- Never store plaintext recovery codes, browser proofs or authenticator secrets. Never log request bodies, QR codes, cookies, assertion responses or SQL parameters.
- Mutations take the user write fence, lock the owner, then read the live session. Failed proofs must consume their attempt. Preserve all import and erasure holds.
- Append database migrations with checked hashes. Test parallel attempts and stale sessions on a disposable PostgreSQL database.
