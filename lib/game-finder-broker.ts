import "server-only";

import { createHmac } from "node:crypto";
import { allowsCompatibilityRead } from "./verified-facts-policy.ts";
import { resolveBooleanFeatureFlag } from "./feature-flags.ts";
import type { FinderDetail, FinderHistoryGame } from "./lzyumi-custom-game-finder.ts";
import { riotIdKey, splitRiotId } from "./riot-id.ts";

type GameFinderBrokerResponse = {
  resolvedRiotId: string;
  areaId: number;
  historyCount: number;
  detailsChecked: number;
  failedDetails: number;
  games: Array<{ game: FinderHistoryGame; detail: FinderDetail }>;
};

export class GameFinderBrokerError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly retryAfterSeconds = 0,
  ) {
    super(message);
    this.name = "GameFinderBrokerError";
  }
}

function clean(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function brokerConfiguration() {
  if (!allowsCompatibilityRead()) {
    throw new GameFinderBrokerError("Custom game discovery is unavailable.", 503, "unsupported_operation");
  }
  // The deployed Game Finder service and the web app share these configuration names.
  if (!resolveBooleanFeatureFlag("china-stats.broker", { runtime: "web" })) {
    throw new GameFinderBrokerError("Player search is temporarily unavailable.", 503, "broker_disabled");
  }
  const secret = clean(process.env.CHINA_STATS_BROKER_SECRET);
  const rawUrl = clean(process.env.CHINA_STATS_BROKER_URL);
  const base = URL.canParse(rawUrl) ? new URL(rawUrl) : null;
  const localDevelopment = process.env.NODE_ENV === "development" && base?.protocol === "http:"
    && ["localhost", "127.0.0.1", "::1"].includes(base.hostname);
  if (!secret || !base || (base.protocol !== "https:" && !localDevelopment)) {
    throw new GameFinderBrokerError("Player search is temporarily unavailable.", 503, "broker_unconfigured");
  }
  base.pathname = base.pathname.replace(/\/+$/, "") + "/game-finder/search";
  base.search = "";
  base.hash = "";
  return { url: base, secret };
}

export function gameFinderBrokerSubject(accountId: string) {
  const { secret } = brokerConfiguration();
  return `account:${createHmac("sha256", secret).update(accountId).digest("hex")}`;
}

const errorMessages: Record<string, string> = {
  identity_not_found: "That exact Riot ID could not be found on the selected server.",
  identity_mismatch: "The lookup returned a different player identity.",
  provider_unavailable: "Player data is temporarily unavailable. Try again shortly.",
  provider_malformed: "Some player data was incomplete. Try again shortly.",
  rate_limited: "Too many lookups right now. Try again in a moment.",
};

export async function searchCustomGamesThroughBroker({
  riotId, areaId, targetDate, dayWindow, subject, fetchImpl = fetch,
}: {
  riotId: string;
  areaId: number;
  targetDate: string;
  dayWindow: number;
  subject: string;
  fetchImpl?: typeof fetch;
}): Promise<GameFinderBrokerResponse> {
  const { url, secret } = brokerConfiguration();
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
        "X-ECL-Subject": subject,
      },
      body: JSON.stringify({ riotId, areaId, targetDate, dayWindow }),
      cache: "no-store",
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    throw new GameFinderBrokerError("Player data is temporarily unavailable. Try again shortly.", 503, "broker_unreachable");
  }

  const value = asRecord(await response.json().catch(() => null));
  if (!response.ok) {
    const code = clean(value?.code) || "broker_error";
    const fallback = clean(value?.message) || "Player data is temporarily unavailable.";
    throw new GameFinderBrokerError(
      errorMessages[code] ?? fallback,
      response.status >= 500 ? 503 : response.status,
      code,
      Number(response.headers.get("retry-after")) || 0,
    );
  }
  const requested = splitRiotId(riotId);
  const resolved = splitRiotId(clean(value?.resolvedRiotId));
  if (
    !value || value.areaId !== areaId
    || riotIdKey(requested.riotName, requested.riotTag) !== riotIdKey(resolved.riotName, resolved.riotTag)
    || !Array.isArray(value.games) || value.games.length > 12
    || value.games.some((entry: unknown) => {
      const row = asRecord(entry);
      const game = asRecord(row?.game);
      const data = asRecord(asRecord(row?.detail)?.data);
      const shape = clean(data?.rosterShape);
      return !clean(game?.gameId) || !data || !["3v3", "4v4", "5v5"].includes(shape)
        || data.rankedInhouseEligible !== (shape === "5v5");
    })
  ) {
    throw new GameFinderBrokerError("Some custom-game evidence was incomplete. Try again shortly.", 503, "broker_malformed");
  }
  return value as GameFinderBrokerResponse;
}
