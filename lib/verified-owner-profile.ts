import "server-only";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { accountPlayerProfileSelect, toPlayerProfileDto } from "@/lib/account-profile-dto";
import { formatLzyumiRank, getLzyumiRankRows } from "@/lib/hub-profile";
import { LZYUMI_SNAPSHOT_VERSION, toStoredLzyumiProfileSnapshot } from "@/lib/lzyumi-snapshot";
import { isSameLzyumiSnapshotWriteTarget } from "@/lib/lzyumi-snapshot-write";
import { readRankedMatchDetail } from "@/lib/ranked-match-detail";
import client from "@/report-engine/verified-facts.cjs";

const identity = {
  id: true, openId: true, chinaServerId: true, riotName: true, riotTag: true,
  lzyumiLastLookupAt: true, verificationStatus: true, accountStatus: true,
} satisfies Prisma.AccountProfileSelect;
type Owner = Prisma.AccountProfileGetPayload<{ select: typeof identity }>;
type Card = {
  id: string; queue?: string; champion?: string; won?: boolean | null; playedLocalTime?: string;
  kills?: number | null; deaths?: number | null; assists?: number | null; items?: (number | null)[];
};
type Rank = { queue: "solo" | "flex"; tier: string; lp: number; wins: number; losses: number };
type Section = {
  version: number; observedAt: string; completeness: string; freshness: string;
  schemaVersion: string; section: string; visibility: string; availability: string;
  source: string; transport: string; id: string;
  data: { games?: Card[]; ranks?: Rank[]; leagueEligible?: boolean; verified: boolean;
    server: string; riotId?: string; scoutingTag?: unknown };
};

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Owner profile unavailable");
}

function authorized(owner: Owner | null): asserts owner is Owner & { openId: string } {
  check(owner && owner.accountStatus === "ACTIVE" && owner.verificationStatus === "VERIFIED"
    && owner.openId?.trim() && owner.riotName.trim() && owner.riotTag.trim()
    && (owner.chinaServerId === 1 || owner.chinaServerId === 31));
}

// This read is deliberately narrower than the refresh worker. Only test
// loopback, explicit service provenance and a pre-reviewed account binding.
function settings(owner: Owner) {
  const env = process.env;
  const url = new URL(env.ECL_FACTS_ORIGIN ?? "");
  const source = env.ECL_FACTS_SOURCE;
  const transport = env.ECL_FACTS_TRANSPORT;
  const token = env.ECL_FACTS_TOKEN;
  check(env.NODE_USE_ENV_PROXY !== "1" && !process.execArgv.includes("--use-env-proxy")
    && !env.NODE_OPTIONS?.includes("--use-env-proxy") && url.origin === env.ECL_FACTS_ORIGIN && url.protocol === "http:" && url.port
    && ["127.0.0.1", "[::1]"].includes(url.hostname)
    && source && transport && token && /^[!-~]{32,}$/.test(token)
    && [source, transport].every(value => /^[a-z0-9][a-z0-9_-]{0,127}$/.test(value))
    && (source === "synthetic") === (transport === "fixture"));
  const links = JSON.parse(env.ECL_FACTS_BINDINGS ?? "");
  const key = client.bindingKey({ profileId: owner.id, chinaServerId: owner.chinaServerId, openId: owner.openId });
  const playerId = links?.[key];
  check(typeof playerId === "string" && /^[a-z0-9_-]{1,128}$/i.test(playerId));
  return { root: url.origin + "/v1/players/" + playerId, playerId, token, source, transport };
}

async function read(url: string, token: string, signal: AbortSignal): Promise<Section> {
  const response = await fetch(url, {
    method: "GET", signal, redirect: "error", cache: "no-store",
    headers: { authorization: "Bearer " + token },
  });
  if (response.status !== 200 || !response.body || !/^application\/json\b/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel();
    throw new Error("Section unavailable");
  }
  const stream = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await stream.read();
      if (done) break;
      bytes += value.length;
      check(bytes <= 2 * 1024 * 1024);
      chunks.push(value);
    }
  } finally {
    await stream.cancel().catch(() => {});
  }
  const correlation = response.headers.get("x-correlation-id");
  const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  check(correlation && body?.correlationId === correlation);
  delete body.correlationId;
  return body;
}

function rankRows(ranks?: Rank[]) {
  // The current rank renderer would treat a lone Flex row as Solo.
  check(ranks && ranks.some(row => row.queue === "solo"));
  return ranks.map(row => {
    check(/^[\p{L}\p{N} .+-]{1,80}$/u.test(row.tier) && row.tier.trim() && row.tier !== "-"
      && [row.lp, row.wins, row.losses, row.wins + row.losses].every(n => Number.isSafeInteger(n) && n >= 0));
    const total = row.wins + row.losses;
    return { type: row.queue === "solo" ? "单双排" : "灵活排位", tier: row.tier,
      winPoint: row.lp, wins: row.wins, losses: row.losses, total,
      ...(total > 0 && { rate: 100 * row.wins / total }) };
  });
}

function displayCard(game: Card) {
  check(game.champion && /^[\p{L}\p{N} .'-]{1,80}$/u.test(game.champion) && typeof game.won === "boolean");
  const score = [game.kills, game.deaths, game.assists];
  return {
    championId: game.champion, isWin: Number(game.won), titleTime: game.playedLocalTime,
    rankedDetail: readRankedMatchDetail({
      kda: score.every(n => n != null) ? score.join("/") : undefined,
      itemIds: game.items?.map(item => item ? String(item) : null),
    }),
  };
}

// Fetch only registered fact paths. This path cannot request a new acquisition,
// submit an owner refresh, create a report or write an ECL account snapshot.
export async function readVerifiedOwnerProfile(userId: string) {
  check(process.env.ECL_FACTS_OWNER_READ === "cached" && ["test", "development"].includes(process.env.NODE_ENV));
  const where = { userId };
  const owner = await prisma.accountProfile.findUnique({ where, select: identity });
  authorized(owner);
  const { root, playerId, token, source, transport } = settings(owner);
  const server = owner.chinaServerId === 1 ? "ionia" : "super";
  const target = { server, playerId, riotId: owner.riotName + "#" + owner.riotTag };
  const signal = AbortSignal.timeout(5_000);
  const first = await read(root, token, signal);
  const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase();
  check(first.schemaVersion === "1" && first.section === "profile" && first.visibility === "ecl"
    && first.availability === "available" && first.freshness === "fresh" && first.completeness === "complete"
    && first.id === playerId && first.source === source && first.transport === transport
    && first.data.verified === true && first.data.leagueEligible !== false && first.data.scoutingTag === undefined
    && first.data.server === server && first.data.riotId && normalize(first.data.riotId) === normalize(target.riotId));
  const histories = ["", "?queue=solo", "?queue=flex"].map(suffix => root + "/history" + suffix);
  const [all, solo, flex] = await Promise.all(histories.map(url => read(url, token, signal)));
  // A history revision can advance independently of the profile. Require two
  // matching reads of every section across one common interval.
  const confirmed = await Promise.all([root, ...histories].map(url => read(url, token, signal)));
  check(isDeepStrictEqual([first, all, solo, flex], confirmed));
  const profile = confirmed[0];
  const current = await prisma.accountProfile.findUnique({
    where, select: { ...accountPlayerProfileSelect, openId: true, lzyumiRawProfile: false,
      lzyumiRankedGames: false, lzyumiRecentStat: false, currentRank: false, kookVerifications: false },
  });
  authorized(current);
  check(isSameLzyumiSnapshotWriteTarget(current, owner));
  const nowMs = Date.now();
  const sections = [profile, all, solo, flex];
  const oldest = Math.min(...sections.map(f => Date.parse(f.observedAt)));
  check(oldest >= (current.lzyumiLastLookupAt?.valueOf() ?? 0)
    && sections.every(f => f.freshness === "fresh" && f.completeness === "complete" && f.version > 0));
  for (const [queue, history] of [["all", all], ["solo", solo], ["flex", flex]] as const) {
    const result = client.inspectWindowProjection({ target, source, transport, profile, history, nowMs }, queue);
    check(result.status === "compatible" && !result.stale);
  }
  const rankedIds = new Set<string>();
  const general = new Map(all.data.games!.map(game => [game.id, game]));
  function ranked(history: Section) {
    // Validate every row, including rows beyond the existing ECL display size.
    return history.data.games!.map(game => {
      check(!rankedIds.has(game.id));
      const observed = general.get(game.id);
      check(!observed || ((!observed.queue || observed.queue === game.queue)
        && observed.champion === game.champion && observed.won === game.won));
      rankedIds.add(game.id);
      return displayCard(game);
    }).slice(0, 20);
  }
  const raw = toStoredLzyumiProfileSnapshot({
    battleInfo: { mapOneInfoList: rankRows(profile.data.ranks) },
    data: all.data.games!.map(displayCard),
  }, new Date(profile.observedAt));
  const rankedGames = { _eclSnapshotVersion: LZYUMI_SNAPSHOT_VERSION,
    soloGames: ranked(solo), flexGames: ranked(flex) };
  return toPlayerProfileDto({
    ...current, kookVerifications: undefined, currentRank: formatLzyumiRank(getLzyumiRankRows(raw).solo).label,
    lzyumiLastLookupAt: new Date(oldest), lzyumiRawProfile: raw, lzyumiRankedGames: rankedGames, lzyumiRecentStat: null,
  });
}
