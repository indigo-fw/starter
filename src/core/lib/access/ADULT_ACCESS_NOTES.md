# Adult content access

Free core extension point, added 2026-10-23. Modules that can show adult content call requireAdultAccess (or checkAdultAccess for a reason) with the customer, organization and a short purpose. The deployment registers one policy with setAdultAccessPolicy at server start. No policy means every request is denied (not_configured), so installing a module never exposes adult content by itself.

A request also says what it is for. `access: 'files'`, the default, hands over explicit photos, videos or their URLs. `access: 'function'` only runs a feature, and everything explicit it makes is checked again with `files` before anyone receives it. A policy may answer the two differently, for example let a free member ask for a photo and show it only after a membership starts. A caller that forgets the field gets the stricter answer. assertMediaDeliveryPolicy in core-chat takes the same field: chat, retries and gift photos use `function` while they render, the locked gallery preview uses it for a blurred derivative, and every route that returns the file itself leaves it out.

Denials are FORBIDDEN, so list endpoints that skip forbidden items keep working. The message distinguishes age_verification_required, membership_required and region_blocked; checkAdultAccess returns the reason and an optional required verification level for UI that offers verification.

Feature limits of a plan stay with each module's plan features. A deployment whose explicit files belong to a membership answers membership_required for them here, so no delivery path can forget it. A malformed policy answer is a denial. The registration is process-global so startup and route bundles share it.

Callers in core: core-chat-scenes for adult tiers (1 and 2), response alerts and reach-out ask for the feature. The project media delivery policy asks for the files.

## Native age verification

Added 2026-10-23 in free core (src/core/lib/access/age-verification.ts, migration 0059). A deployment registers providers with registerAgeVerificationProvider; each declares the level a completed session grants. Core stores attempts (cms_age_verification_attempts) and one upgrade-only level per account (cms_user_age_levels, enforced in code and by a database trigger). Both tables carry account write fences, are erased with the account and appear in the account export without provider session ids.

Starting reserves an attempt under a per-account advisory lock before the provider call, so a double click opens one provider session; an open session is resumed instead of replaced. Failed attempts are capped per day (configureAgeVerification, default 3). The status query polls an open session once and re-polls the newest failed session that is still alive, because providers allow in-portal retries.

Yoti ships as `createYotiProvider({ level, thresholds })` in providers/yoti.ts. Level and thresholds have no defaults, because both are the deployment's legal policy. It reads YOTI_API_TOKEN and YOTI_SDK_ID. MOCK_YOTI=true and YOTI_BASE_URL (a stand-in server) are refused unless BETTER_AUTH_URL or NEXT_PUBLIC_APP_URL is a local or staging address, and the mock also beside real credentials.

The callback (/api/age-verification/<provider>/callback) is an unsigned browser redirect. Only the provider's own result moves an attempt to complete, and the granted level comes from the provider registration, never the request. A completed attempt answers from its stored level without another provider call. Provider polls are budgeted per session and entry point, failing open without Redis: the callback has its own 10 per 10 minutes, and status checks (open-session polls and failed-session re-polls) share a separate 60 per 10 minutes that fits a page refreshing every 10 seconds, so a status page can never throttle the callback. A throttled callback returns to the status page.

The deployment's adult access policy decides what a level means. The /age-verification page and AgeVerificationPanel start or resume verification and show the outcome. The page translates every panel string with getServerTranslations and passes them as `labels`, because public client components use useBlankTranslations, which never reads the catalogue (and the extractor does not collect its strings). The retry message carries `{time}` so each language can place the local retry time.
