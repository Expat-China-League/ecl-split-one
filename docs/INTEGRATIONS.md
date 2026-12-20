# ECL integration contracts

Last reviewed: 2026-12-03

This document records responsibilities and invariants, not credentials. Supported variable names live in `.env.example`; real values stay outside version control.

## Lzyumi

Lzyumi is ECL's primary external provider for China-server Riot identity, rank, match history, and match details.

### Profile/rank/history flow

- The server signs a short-lived request through `/api/lzyumi-sign`.
- The authenticated player's browser fetches that URL so a provider that blocks cloud IPs sees the residential connection.
- Opening another player's public profile currently renders the last verified snapshot and timestamp without signing or sending Lzyumi requests from the viewer's browser. The planned ADR 0006 action lets an authenticated active ECL profile with verified KOOK linkage request a server-to-server refresh of a stale target; it never accepts a browser provider response. On `/hub/me`, enabling manual refresh permits makes the explicit owner action own stale refresh; disabling the flag restores the legacy automatic owner refresh.
- Filter `1`: resolved identity/profile/rank.
- Filter `2`: Solo/Duo history.
- Filter `3`: Flex history.
- Browser signing uses `/lzyumi/lol/info` for profile/history, `/lzyumi/lol/info/getPlayerRecentStat` for optional recent stats, and `/lzyumi/lol/info/findOrderDetailInfoAll` for match detail.
- Every browser-signed `/lzyumi/lol/info` profile/history request includes `modelId=1`, matching the current authenticated report-engine lookup contract. A code-`1` response with null identity/history remains a failed lookup and never advances snapshot freshness.
- Profile and history success requires HTTP success, endpoint application code `1`, and the expected object/array shape. HTTP errors, malformed payloads, and application codes `6`, `7`, or `8` are provider failures, never valid empty history.
- Identity lookup uses a bounded cascade: bare Riot name, full `name#tag`, then saved-`openId` variants when available. A bare-name response is only a candidate until `battleInfo.nameInfoNew`, `areaId`, and `openId` prove the expected full identity. Lzyumi has been observed returning code `1` with `battleInfo: null` and `data: null` for the full ID while the bare name resolves the exact same `name#tag`; that response is `IDENTITY_NOT_FOUND`/`INCOMPLETE_LOOKUP`, not empty history.
- The authenticated owner's browser refresh receives at most five server-built identity attempts in that order: bare name, full ID, bare name plus the stored `openId`, full ID plus the stored `openId`, and stored-`openId` only. This applies to the permit-backed manual path and the flag-off legacy implicit path. The server adds stored identity data only for the authenticated owner's profile; the browser cannot choose another target identity. Solo/Duo and Flex provider requests start only after one attempt resolves the exact full Riot ID and China server, and their server-signed `openId` must match the resolved identity.
- Browser identity resolution reports one explicit terminal state: `RESOLVED`, `IDENTITY_NOT_FOUND`, `IDENTITY_MISMATCH`, `INCOMPLETE_LOOKUP`, `THROTTLED`, or `AUTH_FAILURE`. HTTP errors, malformed responses, code `8`, and exhausted mixed/incomplete attempts are `INCOMPLETE_LOOKUP`; they never become empty history. Code `6` is `AUTH_FAILURE` and code `7` is `THROTTLED` for these profile endpoints.
- `HISTORY_EMPTY` is valid only after identity resolution succeeded and the requested history endpoint returned a coherent empty array. Filter `1` may include localized custom-game history rows; `title` containing `新模式` is a discovery candidate only, and final custom-game acceptance still requires detail `gameType === CUSTOM_GAME` plus the normal server, identity, time, roster, and duplicate checks.
- `getPlayerRecentStat`/champion recency is optional. It requires its own code-`1` object contract; failure must result in an explicit unavailable section, not retained stale champion data presented as fresh.

The profile DTO can display verified details supplied with a Solo/Duo or Flex
history row. It validates per-match K/D/A and the seven final item IDs
independently. The server resolves item names from the local catalog before
returning the build to the profile.

The admin-session-protected custom-game finder at `/admin/game-finder` is a separate
read-only operator discovery surface. The legacy `/hub/search-engine` route only
redirects to this protected admin route. Unlike the owner-refresh browser flow,
the finder calls the authenticated `report-engine` broker so a provider network
rejection in the operator's browser does not invalidate discovery. The worker
tries the bounded identity cascade, accepts a response only after exact
full-ID/server/`openId` verification, and loads history filters `1` through `8`.
It deduplicates opaque game IDs, considers at most twelve dated detail candidates,
and fetches those details sequentially. The finder uses China calendar days
(UTC+8) and the selected window of zero, one or three days on either side.
An explicit year takes precedence. A month and day without a year must fall
inside that window, including across New Year. Invalid dates and clocks are
skipped before requesting details. A result is shown only when structured detail reports
`gameType === CUSTOM_GAME` and the searched participant matches both full Riot
ID and the verified `openId`. Optional champion/opponent clues affect ranking;
they never weaken identity or custom-game validation. The UI does not expose
`openId`, the broker secret, signed URLs, or raw provider payloads and has no
result-write action. Its operator-only response exposes the opaque provider game
ID because that private identifier is the handoff into a separately reviewed
result workflow; it is never presented as a numeric League Game ID.

Acceptance requires matching the expected full Riot ID, China server, and `openId`. Save profile/rank/Solo/Flex as one coherent snapshot only after every required response passes validation. A rejected replacement preserves the prior snapshot and timestamp; do not independently advance freshness for an unchanged section. Application-code semantics are endpoint-specific and must not be copied to token/session-status endpoints.

#### Explicit manual refresh permit API and owner UI

The OP.GG-style action on `/hub/me` is backed by a durable, short-lived, one-use permit bound to the authenticated owner profile and that same active, verified, stale target profile. The UI reports concise refreshing, success, unavailable, failure, and cooldown states. It is not rendered on a public profile route. `POST /api/hub/lzyumi-refresh-permits` rejects a target owned by another profile, then atomically enforces per-profile cooldown, per-requester cooldown, and a requester rolling-window budget across serverless instances. It returns only the opaque one-use token, expiry, target profile ID, and a fixed signed-browser bundle derived from stored target identity: at most five ordered profile-identity attempts, Solo/Duo filter `2`, Flex filter `3`, and optional recent-stat. The browser resolves and verifies the identity sequentially before making the two history requests, and rejects the bundle if their signed `openId` differs from the resolved identity. `POST /api/hub/lzyumi-refresh-permits/consume` rechecks owner/target equality even for an otherwise valid permit, validates the complete core snapshot against the stored identity, and atomically replaces it while completing the permit. If the verified browser flow fails before consumption, the owner browser reports only an allowlisted terminal code, bounded duration, and attempt count to `POST /api/hub/lzyumi-refresh-permits/outcome`; that endpoint repeats the owner/token/target checks and idempotently changes a live permit from `ISSUED` to `REJECTED`. It never accepts an error message, identity, provider identifier, URL, or raw payload. An ambiguous consume-network failure is deliberately not terminalized because the snapshot transaction may already have committed while its response was lost.

Scheduled discovery in `LzyumiRefreshQueue` adds missing rows and reopens due successes for stale profiles. Existing pending and failed entries retain their deadlines. The consumer picks them up when due. A failed attempt waits six hours unless an authorized administrator explicitly retries it. The scheduled queue owns one background lease per target profile and has no requester-bound lifecycle. The manual-permit store remains separate. The permit ledger is an additive Prisma migration with retention-safe `RESTRICT` relations and no browser-role privileges. The API remains fail-closed unless `LZYUMI_MANUAL_REFRESH_PERMITS_ENABLED=true` and every positive-integer policy variable is present and coherent. With that flag enabled, `/hub/me` renders the saved snapshot without starting the pre-existing implicit owner refresh, leaving a stale snapshot actionable through the permit flow. With the flag disabled, the implicit owner flow remains the immediate rollback. Its background-save route is owner-bound even when a target profile ID is supplied; it cannot be used by a viewer to bypass permit pressure controls. Viewer-triggered refresh uses the durable job in ADR 0006 and has its own cooldowns. An `AccountProfile` write requires the job's verified lease or an authorized owner path. Schema rollout, policy activation, and application deployment remain separate authorization/release boundaries. See ADR 0002 and ADR 0006 for the two distinct authorization, replay, persistence, and rollback contracts.

#### Broker-backed viewer refresh contract and disabled-by-default UI

This contract and its public-profile control are implemented behind a disabled-by-default flag. The requester must be authenticated and resolve to one active `VERIFIED` ECL profile with a non-empty stable `kookId`. The target must be a different active verified profile with complete stored Lzyumi identity and a missing/incomplete or at least 12-hour-old snapshot. The browser submits only the target profile ID; report-engine performs the provider lookup from server-stored identity, and the website revalidates and atomically replaces the snapshot through the common compare-and-swap writer.

Viewer requests use a dedicated durable queue/ledger with one active request per target, a 30-minute target attempt cooldown, four target attempts per rolling day, a two-minute requester cooldown, ten requester attempts per rolling day, at most 100 pending jobs, and initially one processing job across worker instances. Retries converge on one job. Owner refresh remains independent and higher priority. The initial release is feature-flagged and fail-closed; exact persistence, preview, migration, and rollout requirements are defined in ADR 0006.

`POST /api/hub/lzyumi-viewer-refresh-jobs` authenticates the Supabase account and accepts exactly one field, `targetProfileId`; it never accepts identity or provider response data. `LZYUMI_VIEWER_REFRESH_ENABLED=false` is the committed default and returns an unavailable response before any ledger access. When a later environment explicitly enables it after the migration, all seven positive-integer enqueue policy variables must also be present and coherent or the route fails closed. The private claim boundary additionally requires `LZYUMI_VIEWER_REFRESH_LEASE_MS` and `LZYUMI_VIEWER_REFRESH_MAX_CONCURRENT_JOBS`; it accepts a 30-second to ten-minute lease and a one-to-ten processing ceiling. The reviewed initial values are five minutes and one job.

`GET /api/hub/lzyumi-viewer-refresh-jobs?targetProfileId=...` repeats authentication and the complete requester/target pressure decision without creating a row. It returns only ready, cooldown/unavailable, or an existing queued/processing job. Supplying the exact returned `jobId` polls only that target's allowlisted job status and terminal code. It never returns requester IDs, Riot identity, `openId`, lease material, provider data, or raw errors. The client hides the control for an ineligible requester/target, rejoins deduplicated work, preserves the current snapshot while polling, and refreshes the existing public privacy projection only after `COMPLETED/SNAPSHOT_REPLACED`.

`lzyumi_viewer_refresh_jobs` stores only requester/target `AccountProfile` foreign keys, lifecycle state, a zero-or-one attempt count, an optional hashed lease token and expiry, timestamps, and an enum terminal code. A partial unique index permits only one `PENDING` or `PROCESSING` job per target, both foreign keys use `RESTRICT`, and browser roles receive no table privileges. Cooldown and rolling-window queries reserve capacity at `requested_at` and move the effective attempt time forward to `attempted_at` when the worker claims the one allowed provider attempt. HTTP duplicates return the existing active job instead of adding pressure.

`GET|POST /api/jobs/lzyumi-viewer-refresh` accepts only the established report-engine secret. Claim rechecks the target and snapshot freshness, terminalizes stale leases without retry, and returns the exact stored identity plus one opaque lease only to the trusted worker. The worker performs the bounded provider lookup and returns a minimized profile/Solo/Flex/optional-recent projection or one allowlisted terminal code; it never returns raw errors. Finalize verifies the lease hash, locks and reloads the target, rejects an identity edit or newer snapshot, repeats provider identity/shape validation, and commits snapshot replacement plus `COMPLETED/SNAPSHOT_REPLACED` in one transaction. Repeating a terminal finalization with the same token is idempotent; a wrong or expired token cannot write. Flag activation, isolated preview, and production canary remain separate release boundaries.

Viewer claim and successful finalization lock both profiles in ID order and recheck the original requester's active status, verification and KOOK link. Loss of eligibility cancels the job as `CANCELLED/TARGET_INELIGIBLE` without changing the snapshot or removing the request from the cooldown ledger. Rejoining an existing job does not transfer responsibility for that request. An in-flight read may already have occurred when access changes. Owner jobs retain the owner eligibility rules.

#### Remaining refresh ownership and retention

- Owner permit-backed browser refresh is the primary ordinary Hub path. The flag-off implicit owner browser flow remains its rollback.
- The admin browser batch is an explicit operator fallback. Its list, direct-cloud fallback, and save routes require the exact admin session before request parsing or database/provider work. The browser echoes the listed prior lookup timestamp, and the save rejects if that snapshot version or its stable identity changed during the residential fetch.
- `GET|POST /api/jobs/refresh-lzyumi-profiles` is a job-secret-protected direct-cloud scout/fallback. No scheduler for it is committed in this repository, and direct cloud access is not assumed to work when Lzyumi blocks cloud IPs. Its queue is operational lease/error state, not permit or audit history. Enqueue never resets an active processing row; claim and terminal updates compare the row status/version plus the exact attempt timestamp.
- The KOOK shared-secret profile refresh endpoints are legacy integration surfaces. They do not authorize a public viewer and do not own normal Hub freshness. The refresh list now exposes the prior lookup timestamp for an explicit write precondition. Older clients that omit it remain compatible but may save only while the current coherent snapshot is still stale or incomplete.

All accepted profile snapshot replacements compare the stored profile ID, full Riot ID, China server, saved `openId`, and previous successful lookup timestamp before writing. Account creation/identity edits lock and recheck that same target after any provider request; the legacy owner route, admin fallback, cloud queue, KOOK save, direct owner refresh, and manual permit consumer use the same identity/freshness guard. A losing writer returns a bounded skipped/conflict result and never advances freshness or mixes sections.

#### Sanitized operational-signal inventory

| Surface | Existing or required signal | Durable state | Explicitly excluded |
| --- | --- | --- | --- |
| Owner permit refresh | `ecl.lzyumi.owner-refresh` operation, allowlisted terminal code, bounded duration/attempt count, and whether a reported browser failure changed the ledger | Permit status, expiry, completion time, and sanitized terminal code | Profile/account/Riot IDs, `openId`, signed URLs, provider codes outside the taxonomy, raw messages/payloads |
| Legacy owner, admin, job, and KOOK refresh writers | Authenticated bounded API result plus the shared compare-and-swap write outcome; scheduled work also retains its bounded queue status/attempt/error lifecycle | Existing snapshot/queue rows only | New duplicate audit rows or provider envelopes |
| Bounded inhouse discovery | One always-on `ecl.lzyumi.bounded-discovery` terminal event with duration, retryability, attempt, history/detail budget, candidate/source counts, stage failure counts, and transport/provider/unknown classification counts | Existing report job retry/terminal state | Player identities, `openId`, provider game IDs, signed URLs, credentials, cookies, raw failure text/payloads |
| Game Finder broker | Bounded failure codes and a retry interval for throttled callers | In-memory request counters | Caller identity, credentials and raw provider responses in logs |
| Prisma schema drift | Manual read-only live-to-datamodel comparison with ignored local summary, SQL, and manifest; optional non-zero drift gate | No database write | Connection URL, live schema artifacts in CI or Git, automatic SQL execution |

Do not add duplicate per-request logs when the listed signal already answers transport/provider class, duration, retry/budget, candidate count, and terminal result. Operational events are structured allowlists, not general-purpose exception serialization.

Every successful writer now stores a bounded display projection instead of the provider envelope: profile rank rows and rendered recent-game fields, optional recent-stat KDA/champion counts, and bounded Solo/Flex display rows. Exact identity is still validated against the provider response before projection, while durable `openId` remains in its dedicated private column. Future snapshot JSON excludes `openId`, provider game IDs, response messages, and unused provider metadata. Existing rows are minimized only when a later coherent refresh replaces them; there is no migration, backfill, or shared-data cleanup in this slice.

Full match evidence in `InhouseReportJob.rawMatchData`, `InhouseSession.reportRawJson`, `MatchGame.ocrRawJson`, and private tournament report `raw`/`evidence` is not profile-cache data. It is restricted to shared-secret worker or authenticated admin boundaries; an authenticated owner-history route may derive normalized display values server-side but never returns the raw envelope. The legacy `/api/ingest-match-game` writer now fails closed before parsing unless the request has an exact admin session or one of the established worker secrets. Public and ordinary player reads receive normalized projections only.

ADR 0005 defines the target lifecycle: preserve normalized historical results and minimal stable dedupe/provenance keys for the life of the competition record; retain full terminal match evidence for 180 days; retain queue error text and closed ignored discovery artifacts for at most 30 days; pause every clock for an explicit legal/dispute/incident/recovery hold. Cleanup is not active. Completed-match UI, champion aggregation, duplicate detection, recovery, screenshot-only correction, and worker confirmation still depend on legacy raw fields. A separately authorized cleanup first needs the listed normalized replacements, hold metadata, compatible backfill/read rollout, read-only dry run, recoverable backup, bounded idempotent apply, cleanup audit, and rollback.

### Match-report worker flow

The report engine is an always-on service used after KOOK queues a report job. It loads the saved ten-player session roster, searches recent games, fetches details, checks time/roster coverage, and sends candidate evidence back to the website. The website owns result authority and the database commit.

The optional bounded Lzyumi discovery mode fetches each history filter across the prioritized session roster before advancing to the next filter, with concurrency capped at two. This roster-first traversal prevents one reporter's stale history from consuming the complete request budget before another participant can expose the shared custom game. It deduplicates opaque provider game IDs and applies the session window and already-reported checks before detail lookup. Observed `battleTypeInfo` values are only a history prefilter: acceptance still requires detail `gameType === CUSTOM_GAME`, verified provider identity, roster coverage, and the existing website-side duplicate validation. A structurally complete, symmetric 3v3 or 4v4 custom detail is classified as a terminal `non-5v5` exclusion: it is not retried as provider-incomplete and cannot produce a result or LP. Only a complete 5v5 proceeds to normal roster review. Partial, asymmetric, contradictory, or identity-incomplete detail remains an incomplete provider response and fails closed. Roster matching uses the stable saved `openId` plus China server when available, so a mutable Riot ID snapshot cannot hide the same durable player; missing, ambiguous, or conflicting stable identity still fails closed, and Riot ID is only the compatibility fallback when no saved `openId` exists. History and detail calls have separate hard request ceilings, details are fetched sequentially until one candidate passes, and provider codes `7`/`8` start a short in-process cooldown. Keep `legacy` as the immediate rollback setting until a controlled full KOOK golden-path canary records a correct preview, one confirmed 10/10 ingestion, and the next-session transition; activation or an isolated provider probe alone is not rollout verification.

If a bounded lookup has any failed history or detail request and no exact match, the result is an incomplete provider lookup. It must not downgrade that failure into a conclusive roster miss, time-window miss, or stale closest-candidate message. Incomplete, provider-pressure, no-candidate, and stale-only discovery outcomes are retryable: the website returns the same durable job to `PENDING` with bounded backoff and a hard attempt ceiling. An exact validated match may still succeed when an unrelated lookup failed. Roster/identity validation failures remain non-retryable and fail closed.

Queuing `!report` atomically transitions the session from `ASSIGNED` to `REPORTING`. `REPORTING` sessions remain eligible for discovery, preview confirmation, the Hub/admin reporter, and the final atomic result commit, but they do not block creation of the next `ASSIGNED` inhouse. A failed discovery does not cancel the session; a later numbered `!report` can create a fresh bounded job. Explicit admin cancellation atomically marks the session and any active discovery/confirmation job `CANCELLED`; cancelled or concurrently changed state cannot be overwritten by a late worker preview. `CANCELLED` sessions remain excluded from reporting.

After the website presents a candidate, `!yes` acknowledges quickly and queues durable confirmation work instead of holding the KOOK request open for the complete ingestion. The report engine claims that confirmation job and submits the saved candidate to the website. The website revalidates the actor, session, roster, time window, provider game ID, and duplicate state before committing. Duplicate `!yes` commands must converge on the same job/result.

The worker supports a configurable source and retains a WeGame path, but Lzyumi is the primary/default provider when its token flow is configured. Lzyumi provider application code `7` is treated as throttling/transient pressure and uses bounded retry/backoff with conservative concurrency.

Bounded discovery emits exactly one always-on sanitized terminal event per attempt. The event classifies match, incomplete-provider, non-5v5, roster-miss, out-of-window, no-match, provider-pressure, request-budget, or unexpected failure and records only bounded numeric budgets/counts, transport/provider/unknown failure classes, and retryability. Human-readable roster/candidate diagnostics may remain in the private durable job response, but they must not be copied into worker logs.

When a configured Lzyumi API token is rejected, a non-`direct` worker may fall back to the provider's authenticated browser page. History and detail calls run through that page so its dedicated persistent profile supplies the provider session without returning the token to ECL code or logs. Provider code `6` means the browser must log in again and permits one bounded session refresh; code `8` may select the browser fallback but is treated as a provider/network failure rather than definitive login evidence. Browser page-flow requests are serialized because the provider page keeps lookup state in shared DOM controls. All browser-backed reads also hold a shared session lease, while browser reset and login take an exclusive lease; a reset must wait for active history/detail reads and block new reads until the replacement session is ready.

The verified match contract exposes provider game ID, history title/time, structured game type/mode, participants, teams, and match statistics. The current Lzyumi payload does not expose the human-entered custom-lobby name. Labels such as `IH #072` belong to the ECL session and are linked to the provider game; a localized history `title` is not a lobby name.

Never place a token, cookie, login, signed URL, provider response containing player data, or local browser profile in a tracked file.

### Temporary Deepward ranked lookup

#### Capacity measurement

While the Deepward broker is enabled, the Report Engine emits `ecl.lzyumi.capacity_ready` on startup. Count `ecl.lzyumi.request` by `startedAtMs` in rolling 60-second and daily windows. Each event represents one completed or failed attempt to the configured history, detail or recent-stat endpoint. This includes retries, direct fallbacks and statistics requested automatically by the page. The same process also serves ECL. These are shared service totals and do not track an individual account. A single profile or a detail after cache expiry may produce multiple requests.

Group by `operation` and `transport`. Use `status` for HTTP results, `failed` for transport failures and `durationMs` for elapsed time. A zero status means no HTTP status was available. `providerCode` includes only known codes 1, 2, 6, 7 and 8 when available. Compare HTTP 429, 503 and `retryAfterSeconds` with successful throughput and latency per operation. A provider code or a generic 502 alone cannot identify a quota. Local refusals have a separate `ecl.deepward.gate` event with reason `busy` or `window`. They never start an upstream request.

These measurements are passive. They leave the single in-flight request, pacing and retry policy unchanged. The events exclude URLs, account and game identifiers, raw headers, payloads and exception text. One-shot diagnostic commands keep their existing output.

#### Readiness after a deployment

Railway can report `SUCCESS` while the history page is still loading. The `ecl.lzyumi.capacity_ready` event confirms only that measurement is enabled. In the production `browser-strict` setup, the worker signs in automatically with a username and password, without a preset token. The login and history pages share an origin. In this setup, look for these messages in order in the new deployment's logs before starting a manual backfill.

1. `Lzyumi browser session authenticated.`
2. `Lzyumi history page ready.`

Waiting for the page can consume the 45-second window for starting provider calls. A call already in progress may finish later. Check the original job and its retries before submitting another request.

ECL and Deepward share the authenticated browser session. When changing Deepward request spacing, monitor ECL report processing and profile refresh latency alongside upstream traffic.

#### Lookup contract

An independent `REPORT_ENGINE_DEEPWARD_RANKED_SECRET` enables `POST /deepward/ranked` on the Report Engine listener. Only the Deepward worker should hold this Bearer credential. The endpoint takes a full `riotId` and `areaId` (`1` for Ionia or `31` for Super Server). It allows two requests per minute and one concurrent request per Report Engine process. Removing the credential disables the route.

The lookup reuses the configured Lzyumi session for a profile and two ranked history filters. Each lookup can start at most eight upstream history calls, with no new call after 45 seconds. Every returned envelope must identify the requested full Riot ID, server and provider player ID. The route never writes ECL data or returns provider session credentials.

The bridge forwards allowlisted fields from a successful, verified provider response. It preserves scalar visibility annotations such as `publicInfo`, `hidden` and `historyVisibility` at their original scopes. Those annotations describe the response. They never authorize a request, establish identity, convert a provider error to success or remove statistics supplied with a successful result. ECL account visibility and the other broker routes are unchanged.

`profile.data` carries up to 20 recent general match summaries from filter 1. `histories.SOLO_DUO` and `histories.FLEX` retain the responses to filters 2 and 3, each with up to 20 summaries. Deepward must reconcile duplicate game IDs before assigning a queue. Explicit provider queue IDs are preserved even when the filter disagrees.

The bridge skips individual cards without a valid game ID, unsupported custom games and malformed game modes. A history is `null` when a lookup exhausts its player alternatives without a verified response for a filter or when every returned row was unusable. An empty data array in a verified ranked envelope means the provider supplied no games. An unavailable history must never advance that history's saved timestamp. Provider errors, conflicting envelope identities and malformed history containers remain errors.

For an approved read-only visibility check, run `node worker.js --check-player "<name#tag>" --area-id 1 --ranked-visibility` from `report-engine`. A second `--check-player "<name#tag>"` before `--area-id` compares two approved IDs in order on the same server. Use area 1 or 31. This contacts Lzyumi directly through the configured Report Engine adapter and consumes provider requests. The browser path uses a disposable profile and can start a new provider session. No job worker, broker, match details or database writes are involved.

Each JSON line shows the last parsed profile, Solo/Duo and Flex response shapes, normalized visibility labels and projection outcome. A null scope means there was no parsed response for that filter. Only interpret markers on verified identities. `non_public` and `private` represent the literal labels `不公开` and `私密`. Unknown, missing, null and unexpected values cannot establish a privacy choice. Never infer a hidden profile from an HTTP 502 or a failed identity check.

Deploy the Deepward general history migration, web reader and worker before enabling this version of the report engine. Authenticated calls to both Deepward endpoints must send `X-Deepward-History-Version: 2`. An incompatible client receives HTTP 409 before a provider call. This prevents older workers from interpreting annotations as withdrawals or assigning mirrored games to the wrong queue. If rollback is necessary, restore the bridge before reverting the worker.

### Temporary Deepward ranked match detail

The match detail route, `POST /deepward/ranked-detail`, is disabled without `REPORT_ENGINE_DEEPWARD_DETAIL_SECRET`. Set it only for an approved Deepward worker. Use a different credential from the ranked history and Game Finder routes. The worker sends the full Riot ID, server, provider player and game IDs, queue and requested mode. It must select a match already tied to that player in verified history.

Use `queueId` 420 for Solo/Duo, 440 for Flex and 0 for general history. Zero is an internal scope for general-only or non-ranked matches and for repeated games in both filters that lack a reliable ranked queue. A declared ranked queue must match a ranked filter to establish ranked history. Conflicting game evidence invalidates the match verification record. A general detail still needs a matching record and must agree with the provider's original queue and mode when supplied.

`preview` returns only the searched player's combat score, final build and role, plus the recorded time and duration. `full` returns two verified five-player teams. The roster includes complete, unambiguous same-server Riot IDs returned with the verified match, including names supplied without a separate `identityVisibility` marker. Missing, masked or restricted foreign names remain absent. The broker replaces foreign provider IDs with opaque per-match values. A missing or contradictory roster yields an unavailable detail.

The authenticated history page supplies numeric recent and career stats for the verified profile. History cards preserve supplied item slots, combat score and duration, with a fallback to parsing the numeric score and duration from native titles. The broker accepts native match data only when the response URL binds the requested player, server and game, and the history matches the subject, champion, score and team outcome. The broker caches bounded verification records for five minutes and can recheck the profile and both history filters after a cache miss.

Some native general matches use a 56-character profile ID and ten distinct roster IDs. The subject must have a 44-character roster ID. The other nine IDs must also have 44 characters, except that one may have 64. In that format only, a roster without a matching provider ID can identify the subject by a single unmasked full Riot ID with an explicit matching server. The response URL must bind the exact profile and game. The verified history card, champion, combat score, team outcome and roster checks still apply. This applies to one match and creates no persistent identity mapping.

The broker runs one Deepward request at a time, with at most two profile requests and eight match requests per minute, up to nine combined. It stops starting new upstream calls after 45 seconds. The route reads provider data without writing ECL records.

## KOOK

### Owner profile refresh through Report Engine

`LZYUMI_OWNER_WORKER_REFRESH_ENABLED` selects the worker-backed action on `/hub/me`. The authenticated `POST /api/hub/lzyumi-owner-refresh-jobs` derives the target from the caller's ECL profile. GET accepts an optional job ID for that same profile. The response uses the existing refresh status contract and the owner UI reloads the authenticated profile after `COMPLETED/SNAPSHOT_REPLACED`.

The shared ledger distinguishes owner and viewer jobs and enforces one active job per target. Owner requests use their own profile and requester budgets. The same worker verifies the full Riot ID, server, and saved `openId` before the atomic snapshot replacement. If the flag is off, `/hub/me` uses the existing owner refresh configuration.

### Ownership split

The adjacent `ecl-kook-bot` process owns the KOOK gateway connection, parses messages, reads voice membership, sends replies, and moves users between voice channels. The website/API owns verification, eligibility, balancing/session persistence, report jobs, results, and LP.

The bot should remain a thin adapter. Domain behavior belongs in tested web libraries/routes or a deliberate service boundary, not duplicated in `bot.js`.

`!ready` is timeout-safe across the website/KOOK boundary. Once the website has persisted an assigned session, a repeated `!ready` returns move instructions reconstructed from that saved Blue/Red roster instead of creating another session. The bot may retry those KOOK voice moves because moving the same user to the same saved destination is idempotent. An empty move list must never be reported as a successful move, and KOOK HTTP success is insufficient unless the KOOK response also carries application code `0`.

### Authentication

KOOK service calls use the `x-ecl-kook-secret` header and `ECL_KOOK_BOT_SECRET`. Missing configuration must fail closed. Do not log the header or expose it to browser code.

Relevant API groups include:

- `/api/kook/verify` for code confirmation and stable KOOK linkage;
- `/api/kook/commands` for account/ladder/status/report command handling;
- `/api/kook/inhouse` for roster checking and team balancing;
- `/api/kook/inhouse/report` for confirmed result ingestion;
- `/api/kook/tournaments/*` for tournament-facing operations.

### Public command vocabulary

The currently communicated player commands are `!help`, `!verify`, `!me`, `!rank`, `!leaderboard`, `!inhouse`, `!ready`, `!status`, `!report`, `!no`, `!yes`, and `!welcome`; admin operations include force-ready and cancel. The bot also recognizes aliases/internal diagnostics in code. Keep the public help message, bot parser, and API command routing synchronized.

`!leaderboard` keeps its existing standings and reply format and uses the shared `RIOT_ID_PRIVACY_ENABLED` publication policy. Enabled mode suppresses a Riot ID when a matching `AccountProfile` has opted out through `showRiotId`; explicitly disabled mode publishes registered Riot IDs. This is a read-time public projection only; it does not change KOOK identity linkage, ranked-player matching, report confirmation, result ingestion, or stored preferences.

Use stable KOOK user IDs for authorization and linkage. Usernames and channel names are presentation. Channel/user IDs belong in environment configuration, not canonical docs or hard-coded new logic.

### Verification codes

Current web code generates a random `ECL-` code, expires it after 24 hours, and prevents reuse by another account after confirmation. Treat the code like a short-lived password, even if onboarding currently asks users to type it in a public verification channel.

## Supabase Auth

The web and companion use Supabase for player authentication. Only the public anon/publishable key is browser-safe. A service-role key must never use a `NEXT_PUBLIC_*` name or be packaged into the companion.

Authentication establishes the Supabase user. Application routes must then load the corresponding ECL account/profile and enforce resource ownership or role-specific authorization.

## PostgreSQL and Prisma

`prisma/schema.prisma` describes the current expected schema. It is not a deployment history: the repository currently lacks committed Prisma migrations. `prisma db push` is for a disposable local database only.

Any result/LP correction, merge, backfill, season reset, or tournament release can affect historical data and requires an explicit environment, preview, approval, transaction/recovery design, and post-check.

The permanent manual ranked-inhouse import contract is `/api/jobs/manual-inhouse-import`. It accepts only a private reviewed Lzyumi manifest through the report-engine/job credential. `preflight` is read-only and returns a database-bound fingerprint; `apply` is production-only, rechecks that fingerprint under the ranked advisory lock, and atomically inserts only missing ranked games while replaying affected current-season LP. Unregistered fillers require explicit owner approval and are excluded rather than provisioned. A complete symmetric 3v3 or 4v4 is not partial evidence and cannot use that override; both manifest preparation and the server definition reject it. Notifications are always off. Operational steps live in `docs/RUNBOOK.md`.

Lzyumi match history exposes an opaque provider game ID rather than the numeric League Game ID. For an administrator-reviewed tournament recovery, that opaque value may be used as the private external-game identity when the numeric ID is unavailable. It must never be presented as a numeric League ID or exposed in the public tournament response; approval still checks it against tournament, ranked-report, legacy-game, and inhouse-session identities.

## Optional verified player reads

All selectors are server-side and default to the existing paths. Keep them off until the deployment has a reviewed player binding, service credentials, and evidence of equivalent coverage for that workflow. The new reader supports already linked accounts on servers 1 and 31. It cannot identify a new account, supply recent aggregate stats, discover custom games, or approve a report.

| Setting | Scope and behavior |
| --- | --- |
| `ECL_FACTS_WORKER_ROLE` | `combined` preserves the existing worker. `reports-only` keeps report polling and configured brokers on the current owner and skips profile refresh claims. `verified-refresh` claims only enabled profile refresh jobs and never starts a browser or a broker. The usual ECL job credential and refresh flags still apply. |
| `ECL_FACTS_SCHEDULED_SOURCE` | `legacy` keeps the current account and scheduled refresh path. `verified` selects server-side reads for that path with a shared 90-second read budget. |
| `ECL_FACTS_OWNER_READ` | `legacy` keeps the stored owner profile. `cached` enables the local read-only profile rehearsal below. |
| `ECL_FACTS_COMPATIBILITY` | `legacy` preserves existing behavior. In an `isolated` rehearsal, account binding, browser lookup, signing, custom match discovery and new KOOK reports are unavailable. This includes confirmation of pending KOOK reports. Authorized callers can still retrieve completed report receipts. |

Set `ECL_FACTS_COMPATIBILITY=isolated` only on a disposable rehearsal deployment with its own queue. The Hub checks completed report receipts against the signed-in participant locally. It never forwards a submission during isolation. The report polling endpoint rejects authenticated claims with 503 before reading the backlog, including retries and pending confirmations. Previously claimed jobs can still return their status through the existing completion checks. Drain existing claims before switching modes. After restoring compatibility, review pending work before resuming polling.

`node --import tsx --test test/custom-report.test.ts` exercises a separate loopback fixture with generated data. It checks one reporter’s history, a unique game within the session and season, all ten player bindings, team results and individual statistics. The fixture requires a reviewed mapping to the same game ID used for duplicate detection. It cannot claim or submit a report. This test does not establish live custom game coverage or change isolation.

`test/custom-finder.test.ts` checks the read-only Game Finder scorer on the same synthetic 5v5 format. It can rank multiple authorized matches by China date, champion and opponent clues. It relies on the custom detail type without inferring the mode from history labels or numeric categories. Search scores cannot resolve an ambiguous report.

The setting applies per process. The direct lookup probes and ranked backfill scripts check their own environment before starting. Unset or empty values preserve the default. Unknown nonempty values disable compatibility. This setting cannot stop a running worker, browser, broker or scheduled invocation. Keep existing workers off the rehearsal deployment. Use the dedicated `verified-refresh` role for owner and viewer jobs in a separate test environment. Desktop collection and separate administrative imports have independent controls.

Isolation prevents new browser permits and the admin and KOOK player lists used for external refreshes. It also disables direct profile submissions from the Hub, admin and KOOK, even when verified scheduled reads are enabled. Previously issued permits and worker leases retain their usual completion checks. The owner worker requirement still takes precedence over direct submission.

Server-side account, admin and scheduled refreshes, including manual queue retries, require `ECL_FACTS_SCHEDULED_SOURCE=verified` during isolation. Otherwise these routes return 503 after authorization, before selecting players or changing queue state. Admins can still inspect the queue. Isolated failures keep their attempt count, error and next retry time without sending KOOK notifications or marking them delivered. After restoring compatibility, the next eligible failure follows the usual notification policy.

Provide `ECL_FACTS_ORIGIN` (an HTTPS origin), `ECL_FACTS_TOKEN` (a dedicated bearer credential), and `ECL_FACTS_BINDINGS` only to the verified reader. The binding map is a JSON object keyed by lowercase hex SHA-256 of UTF-8 `JSON.stringify([profileId, chinaServerId, openId])` with a numeric server ID. Values are opaque service player IDs. The digest indexes an independently reviewed link. A matching name alone cannot establish that link. Never expose these settings to the browser. HTTP loopback is limited to nonproduction tests.

Pin the approved source and transport with `ECL_FACTS_SOURCE` and `ECL_FACTS_TRANSPORT`. The `synthetic` and `fixture` pair is available for local read rehearsals with `NODE_ENV` explicitly set to `test` or `development`. Scheduled writes and the dedicated worker reject fixture configuration in every environment. The dedicated worker requires an explicit `ECL_SITE_URL` HTTPS origin with no trailing slash and refuses redirects. Keep job credentials and data stores separate per environment.

Each section must match both pins and carry a fresh classification and an observation less than five minutes old, with no future timestamps. ECL rechecks the oldest observation age when finalizing a worker job.

Version 1 history reads require the default window for each queue. The response, `coverage` and `data` may omit `filter` and `champion` or declare `filter: "default"` and `champion: null`. All three must omit `selector`. Individual games retain their champion fields.

The reader checks the bound player, server, full name and tag, fresh profile, Solo rank and both complete history windows. A missing Flex rank is accepted only when the verified Flex window explicitly contains zero games and no previous Flex evidence would be lost. Viewer and scheduled refreshes keep the previous snapshot intact on ambiguous transitions. They never invent a rank or give an old rank a new observation time. It displays at most 20 cards per queue and records the oldest section observation. Recent aggregates are explicitly unavailable on this projection. Missing evidence, an expired lease, or an identity or version conflict prevents replacement. There is no automatic retry through the old source. ECL retains claim, authorization, write and replay checks.

### Verified refresh timing and recovery

A verified scheduled batch shares one 90-second budget, including discovery. The reader keeps its final second for completion. The affected route handlers declare a 120-second execution ceiling to leave headroom. Validate actual hosting support before enabling the selector. Direct account and admin calls share the read policy. An admin batch reports unstarted profiles separately. Only the durable scheduled queue resumes interrupted attempts. The dedicated viewer and owner worker continues to use the lease on its claim.

The scheduled queue claims a due row as `VERIFYING` and sets a reclaim time 100 seconds after claim. An unfinished read becomes `WAITING` with the applicable retry time. Once due, this continuation or an abandoned `VERIFYING` claim gets a turn ahead of the ordinary backlog. A repeat delay moves to `DEFERRED` and competes by due time with ordinary work, using the original keys. Only a subsequent authenticated invocation resumes the work. None of these states counts as a failure. An obsolete failure cannot notify or charge an attempt against a changed profile or another claim. A refusal, invalid evidence or unavailable source still follows the existing failure policy. Results distinguish pending and skipped rows from refreshed and failed rows.

A stable attempt produces two distinct keys sharing an opaque digest. The receiving service must support associating a late second request with the original work. The scheduled client requires the exact version listed for each section on its receipt. It also rechecks identity, permissions, freshness and the current queue claim. It never grants additional time to stale observations. If a manual write already supplied a fresh profile, discovery of that queued retry clears it without requesting data. Validate scheduler cadence against the five-minute freshness window. No recurring invocation is installed here.

Before reverting the scheduled reader, pause automated discovery and claims. The older reader's queue summary omits `WAITING`, `DEFERRED` and `VERIFYING`. Its discovery step can requeue those rows before their retry times. Never call the scheduled route to inspect the queue. Reconcile outstanding work under the current reader, preserving original keys for resumed attempts. Confirm all writers are idle and repeat the count before switching back.

For an isolated rollback rehearsal run `node --import tsx scripts/preflight-refresh-queue.ts` with `NODE_ENV=test` and an explicitly supplied `DATABASE_URL` for the disposable PostgreSQL database. Use `127.0.0.1` or `[::1]`, an explicit port, the public schema and a database name such as `ecl_test` or `ecl_queue_fixture`. The only optional URL setting is `sslmode=disable`.

The command uses a read-only transaction and reports counts across the entire scheduled queue. It rejects connections subject to row filtering. Exit 2 means work remains or a status is unknown. Exit 1 means the check failed. Stop on either result. Exit 0 means every row was `SUCCEEDED` or the queue was empty at the time of the query. This command does not pause writers or authorize a release.

For a rehearsal, drain refresh claims on the combined worker, switch that owner to `reports-only`, then start one `verified-refresh` worker. Leave custom reports and brokers on their existing owner. Exercise the scheduled selector separately. To roll back, stop verified claims, drain or expire outstanding leases, restore `combined` on the original owner, and restore each changed web selector to `legacy`. Never turn ranked cards into custom report evidence.

### Rehearse a linked owner's profile

Use an isolated test account, a separate ECL test database and a local service serving only persisted facts. Set `NODE_ENV` to `test` or `development`. On the web server set `ECL_FACTS_OWNER_READ=cached`, both provenance pins, the reviewed binding map above and an ECL-only test token. Use an HTTP origin on `127.0.0.1` or `[::1]` with an explicit port and no trailing slash. Leave the worker and scheduled selectors unchanged.

Sign in as the active, verified owner and request `GET /api/account/profile?view=profile` without additional parameters. ECL resolves the player from its own account link and checks the full Riot ID, server and ECL visibility. Within a five-second HTTP deadline it reads the profile, fetches the general, Solo and Flex histories in parallel and then rereads all four sections in parallel. Each response must match its correlation header. Both sets of section versions, data and freshness labels must agree even if only a history window changes. ECL rechecks the account binding and saved lookup time before returning a private, uncached response. The client rejects environment proxy mode and omits verification codes.

The profile requires complete, fresh sections at least as recent as the saved lookup. It uses the oldest observation for the displayed lookup time. It requires a Solo rank and leaves a missing Flex rank absent. A complete empty history is valid. ECL checks every card before returning the general history and up to 20 cards per ranked queue. The existing profile format keeps supported KDA, seven-slot builds and yearless local times where supplied. Recent aggregates remain unavailable.

An invalid selector, unavailable service, identity change or rejected evidence yields HTTP 503 with `CAPABILITY_UNAVAILABLE`. Cross-origin browser requests are rejected. This read makes no lookup, refresh, report or snapshot submission. Public profiles, other views and official results remain unchanged. Unset `ECL_FACTS_OWNER_READ` to restore the stored profile. Run `node --import tsx --test test/verified-owner-profile.test.ts` for the synthetic HTTP test with local account and authentication doubles.

### Inspect cached facts locally

Run `node report-engine/inspect-cached-facts.cjs` from the repository root with `NODE_ENV=test` or `NODE_ENV=development`. Use a private process pipe for one UTF-8 JSON object on stdin. Keep credentials and player identifiers out of command arguments, logs and version control.

| Input | Value |
| --- | --- |
| `url` | Isolated HTTP origin on `127.0.0.1` or `[::1]` with an explicit port. Use a service configured for persisted reads only, where a cache miss cannot schedule external work. |
| `token` | Dedicated local bearer credential for cached lookups and the two section reads. |
| `source`, `transport` | Expected provenance values for every returned section. |
| `subjects` | Nonempty list of objects containing `server` (`ionia` or `super`) and `riotId` (full name and tag). |
| `proofKey` | Optional, 32 independently generated random bytes encoded as 64 lowercase hexadecimal characters. Use the same one-time key in each reader for a comparison. Never use a service credential as this key. |

The inspector submits one cached lookup per subject for each of `all`, `solo` and `flex`. It requires an immediate complete receipt and follows only the corresponding profile and history paths. It checks the credential scope through the returned visibility, enforces provenance and subject identity, and validates every card. Missing, restricted, pending or malformed responses fail with a nonzero exit code and a generic reason. There are no redirects, retries or fallback reads.

Output is one aggregate JSON object with overall and per-server counts. Each window counts its own cards in full. `distinctGames` counts overlapping games once per subject. Empty means a complete window with zero cards. Partial windows, missing ranks and stale profiles or histories are counted separately. Staleness uses the service classification and the five-minute observation age limit at read time. A successful inspection always has `officialRefreshEligible: false` because the name lookup lacks an independently reviewed ECL binding. The inspector never starts the worker, claims a job or submits a snapshot.

A card may supply a yearless `playedLocalTime` in `MM-DD HH:mm` format. The inspector accepts February 29, checks the calendar and clock, and leaves the year unknown.

With `proofKey`, a successful run adds a single lowercase hexadecimal `proof`. Compare receipts only for the same ordered subjects and service snapshot. The HMAC-SHA256 key is the decoded byte sequence. Feed each pair in input order and, within a subject, in `all`, `solo`, `flex` order. Each input is the UTF-8 encoding of `JSON.stringify([profile.id, profile.version, profile.observedAt, profile.data, history.version, history.observedAt, history.coverage, history.data])` followed by one LF byte. Preserve the decoded service objects and their original field order. The key stays in the local process and no receipt is emitted on failure. Discard the key after comparing. A matching receipt covers only these fields and conveys no permission to write.

Run `node --test report-engine/test/inspect-cached-facts.test.cjs` for the local HTTP rehearsal with synthetic data.

## Report engine

`report-engine/` polls trusted job endpoints using a worker/job secret. It may read provider credentials from its deployment environment or ignored local environment file. It must not be the final authority for an ECL result: the website revalidates and owns the commit.

Provider concurrency and retry controls use the supported `REPORT_ENGINE_LZYUMI_*` variable names in `.env.example`. Keep production values in deployment configuration, use conservative bounded settings, and never copy tokens or cookies into documentation.

Before a worker deployment, verify its unit tests and a read-only known-player probe. A successful provider lookup does not prove that final `!yes` ingestion is atomic or idempotent.

Malformed Lzyumi history responses are provider failures, not evidence that a game or roster is invalid. The report worker refreshes its browser session and retries them once, may continue when other validated history filters remain usable, and logs only response shape metadata (`code`, top-level keys, and data type). It must never log raw provider payloads, tokens, cookies, `openId` values, or player identities as part of this diagnostic path.

## Windows companion

The Electron companion remains a supported optional runtime for local collection/desktop workflows and historical pilots. An earlier ranked-inhouse reporting pilot required one of the ten participants to run the companion so it could observe the League client and collect a custom-game ID. That is historical behavior: the current Lzyumi-based ranked-inhouse report flow does not require the companion while the provider flow works.

Companion release work has additional signing, updater, packaging, and private-data constraints in `companion/README.md` and `docs/desktop/`. Treat dated tester/release documents as historical checkpoints.

## Failure behavior

| Failure | Required behavior |
| --- | --- |
| Provider unavailable/throttled | Preserve the last verified snapshot with its original timestamp; show refresh failure |
| Identity/server/openId mismatch | Reject the replacement; do not partially save it |
| Optional champion-stat failure | Keep valid identity/rank/history only; clear/mark the unavailable optional section |
| KOOK/worker secret missing or wrong | Return unauthorized; never fall back to public access |
| Duplicate game/report retry | Return the existing completion or no-op; never apply LP twice |
| Partial database failure | Roll back the entire logical result transaction |
| KOOK reply/move fails after ECL write | Preserve durable ECL state and expose a retryable delivery/operations path |
| KOOK/API request times out while background work continues | Do not infer result failure from the transport timeout; inspect the durable job/session and committed match state before retrying or cancelling |
