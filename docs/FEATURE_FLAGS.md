# Feature flag registry

This document is the canonical inventory and operating contract for ECL runtime feature flags. The machine-readable registry lives in `report-engine/feature-flags/registry.json` and is consumed by both the web application and report engine. It lives inside the independently deployed report-engine package so the Railway container remains self-contained; the web app imports that same registry and runtime rather than keeping a second copy.

## Provider boundary

Environment variables remain the default runtime provider. Set the static deployment configuration `ECL_FEATURE_FLAG_PROVIDER=railway` only after a reviewed environment-specific rollout. Railway mode requires a project-scoped `RAILWAY_TOKEN`; the ECL admin session, Railway account tokens, and `RAILWAY_API_TOKEN` are not used by this boundary.

The web runtime initializes the optional provider through the Next.js server startup hook. The report engine initializes it before dispatching any worker or diagnostic mode. Reads stay synchronous from the SDK's in-memory registry. Initialization failure, an unavailable or stale registry, a missing flag, or a type mismatch keeps the exact legacy environment result. The SDK receives an empty evaluation context: ECL sends no user identifier, account attribute, secret, or personal data for targeting.

Provider initialization uses a two-second default timeout, bounded to 250–10,000 ms through `ECL_FEATURE_FLAG_INIT_TIMEOUT_MS`. Failures do not block ordinary requests or worker polling; the provider retries after a bounded delay and emits sanitized source/reason diagnostics without token values or upstream response text.

No Railway flag has been created or activated by this implementation. Changing the provider selector, configuring a token, creating a remote flag, changing a remote value, or migrating a production consumer remains a separate approval.

## Scope contract

Railway flags are project-scoped rather than environment-scoped. ECL uses two logical scopes and must never reuse one project token across them:

- `ecl-production`: the existing production Railway project scope. Production Vercel and the production report engine must receive the same project token only when a production migration is approved.
- `ecl-preview`: a separate non-production Railway project scope. Vercel preview and any preview worker must use only this token and must not receive production write credentials.

The concrete project IDs and tokens remain operator-local configuration and are never committed. The separate preview scope must exist and be verified before the first remote pilot flag is created.

## Active inventory

| Canonical key | Legacy environment key | Runtime | Fallback | Lifecycle |
| --- | --- | --- | --- | --- |
| `china-stats.broker` | `CHINA_STATS_BROKER_ENABLED` | web, report-engine | off | long-lived operational control |
| `lzyumi.manual-refresh-permits` | `LZYUMI_MANUAL_REFRESH_PERMITS_ENABLED` | web | off | temporary release control |
| `lzyumi.viewer-refresh` | `LZYUMI_VIEWER_REFRESH_ENABLED` | web, report-engine | off | temporary release control |
| `lzyumi.owner-worker-refresh` | `LZYUMI_OWNER_WORKER_REFRESH_ENABLED` | web, report-engine | off | temporary release control |
| `hub.player-profile-v2` | `PLAYER_PROFILE_LAYOUT_V2_ENABLED` | web | on; explicit `false` restores V1 | temporary release control |
| `riot-id.privacy` | `RIOT_ID_PRIVACY_ENABLED` | web | on (fail closed) | long-lived privacy control |

Game Finder uses the existing `china-stats.broker` key on both the web and report-engine runtimes. Its name is retained for compatibility with deployed configuration.

The desktop reporting and retention switches mentioned in historical desktop documents are not active in current application code and are not part of the runtime registry.

## Operating rules

- Secrets, credentials, URLs, channel identifiers, signing material, and static deployment configuration are not feature flags.
- Missing or malformed configuration must never enable a write path or weaken a privacy boundary.
- A flag does not replace authentication, authorization, entitlement, validation, database migration, or recovery controls.
- Web and report-engine consumers of the same flag must be verified together before activation.
- Temporary flags require an owner and cleanup condition. Long-lived privacy or operational controls must be labelled as such.
- Preserve the exact legacy parser until a separately reviewed behavior change. The current registry intentionally records differences such as exact `true`, normalized truthy values, and privacy's explicit-`false` opt-out.
- Production creation, value changes, rollout rules, deployment, and migration remain separate approvals.

## Centralized view

After an explicitly approved flag creation and migration, operators will see that migrated key, type, default, and targeting rules in Railway **Project Settings → Feature Flags**. The repository registry remains the code-level contract and safe-fallback source; the Railway dashboard becomes the operational control plane. The ECL admin account is intentionally not a second flag-management control plane.
