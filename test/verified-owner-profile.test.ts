import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import Module, { createRequire } from "node:module";
import test from "node:test";
import client from "../report-engine/verified-facts.cjs";

const subject = {
  id: "ecl-owner", displayName: "Example", chinaServerId: 31, openId: "owner-native-id",
  accountStatus: "ACTIVE", verificationStatus: "VERIFIED", riotName: "Synthetic", riotTag: "12345",
  lzyumiLastLookupAt: null, currentRank: "OLD", lzyumiRecentStat: { internal: "old-aggregate" },
  lzyumiRankedGames: { soloGames: [{ championId: "old-card" }] }, lzyumiRawProfile: null,
};

test("owner profile reads bound cached windows over private HTTP without refreshing or writing", async t => {
  t.mock.method(console, "info", () => {});
  const token = "synthetic-authorization".repeat(2);
  const serviceId = "opaque-player-reference";
  const base = "/v1/players/" + serviceId;
  const now = Date.now();
  const observedAt = new Date(now - 35_000).toISOString();
  let failure = "";
  let profileGets = 0;
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    assert.equal(req.method, "GET");
    assert.equal(req.headers.authorization, "Bearer " + token);
    assert.ok([base, base + "/history", base + "/history?queue=solo", base + "/history?queue=flex"].includes(req.url!));
    const isProfile = req.url === base;
    if (isProfile) profileGets++;
    const queue = new URL(req.url!, "http://127.0.0.1").searchParams.get("queue") ?? "all";
    const games = Array.from({ length: queue === "flex" ? 0 : 25 }, (_, i) => ({
      id: "opaque-game-" + i, champion: "12", won: i % 2 > 0, queue: "solo",
      playedLocalTime: "02-29 11:12", kills: 3, deaths: 2, assists: 1,
      items: [1001, 0, null, 3041, 1056, null, 3340], ignore: "not-public",
    }));
    const count = isProfile ? 1 : games.length;
    const data = isProfile ? {
      riotId: "Synthetic#12345", ranks: [{ queue: "solo", tier: "GOLD", lp: 0, wins: 3, losses: 1 }],
    } : { playerId: serviceId, games };
    const correlationId = "request-" + requests;
    if (failure !== "no-correlation") res.setHeader("x-correlation-id", correlationId);
    const fact = {
      correlationId: failure === "wrong-correlation" ? "other" : correlationId,
      id: serviceId, visibility: "ecl", schemaVersion: "1", version: 3, availability: "available",
      source: "synthetic", transport: "fixture", completeness: "complete", freshness: "fresh",
      observedAt: queue === "flex" ? observedAt : new Date(now - 25_000).toISOString(),
      section: isProfile ? "profile" : "history", coverage: { queue, observed: count, total: count },
      data: { ...data, verified: true, server: "super", unexpected: "not-public" },
    };
    res.setHeader("content-type", "application/json");
    if (failure === "redirect") {
      res.writeHead(307, { location: "/rejected" }).end();
      return;
    }
    if (failure === "denied") { res.writeHead(403).end("denied"); return; }
    if (failure === "offline") { res.destroy(); return; }
    if (isProfile && failure === "version-race" && profileGets === 2) fact.version++;
    if (isProfile && failure === "changed-body" && profileGets === 2) Object.assign(fact.data, { level: 99 });
    if (isProfile && failure === "wrong-audience") fact.visibility = "untrusted";
    if (isProfile && failure === "ineligible") Object.assign(fact.data, { leagueEligible: false });
    if (isProfile && failure === "tag") Object.assign(fact.data, { riotId: "Synthetic#54321" });
    if (isProfile && failure === "rank") Object.assign(fact.data, { ranks: [] });
    if (isProfile && failure === "two-ranks") Object.assign(fact.data, { ranks: [
      { queue: "solo", tier: "GOLD", lp: 4, wins: 3, losses: 1 },
      { queue: "flex", tier: "SILVER", lp: 0, wins: 0, losses: 0 },
    ] });
    if (queue === "solo") {
      if (failure === "history-race" && requests > 4) fact.version++;
      if (failure === "source") fact.source = "unknown";
      if (failure === "wrong-server") fact.data.server = "ionia";
      if (failure === "other-reader") fact.visibility = "other";
      if (failure === "moved") Object.assign(fact.data, { playerId: "someone-else" });
      if (failure === "partial") fact.completeness = "partial";
      if (failure === "stale") fact.freshness = "stale";
      if (failure === "age") fact.observedAt = new Date(now - 300_000).toISOString();
      if (failure === "future") fact.observedAt = new Date(now + 60_000).toISOString();
      if (failure === "invalid-tail") games[24].queue = "flex";
      if (failure === "mismatch") games[24].champion = "3";
    }
    if (queue === "flex" && failure === "missing") Object.assign(fact.data, { games: null });
    res.end(JSON.stringify(fact));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); await once(server, "close"); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  const key = client.bindingKey({ ...subject, profileId: subject.id });
  const settings = {
    NODE_ENV: "test", ECL_FACTS_OWNER_READ: "cached", ECL_FACTS_ORIGIN: "http://127.0.0.1:" + addr.port,
    ECL_FACTS_SOURCE: "synthetic", ECL_FACTS_TRANSPORT: "fixture", ECL_FACTS_TOKEN: token,
    ECL_FACTS_BINDINGS: JSON.stringify({ [key]: serviceId }),
  };
  for (const [name, value] of Object.entries(settings)) {
    const prior = process.env[name];
    process.env[name] = value;
    t.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
  }
  let reads = 0;
  const prisma = {
    accountProfile: {
      findUnique: async ({ where, select }: { where: unknown; select: Record<string, unknown> }) => {
        if (process.env.ECL_FACTS_OWNER_READ === "cached") assert.ok(!select.kookVerifications);
        reads++;
        assert.deepEqual(where, { userId: "test-user" });
        const opened = failure === "wrong-binding" || (failure === "changed-account" && reads > 1);
        return {
          ...subject,
          ...(process.env.ECL_FACTS_OWNER_READ === "cached" && { kookVerifications: [{ code: "not-public" }] }),
          ...(opened && { openId: "new" }),
          ...(failure === "suspended" && { accountStatus: "SUSPENDED" }),
          ...(failure === "unverified" && { verificationStatus: "PENDING" }),
          ...(failure === "earlier" && { lzyumiLastLookupAt: new Date(now - 2_000) }),
          ...(failure === "race" && reads > 1 && { lzyumiLastLookupAt: new Date(now - 100_000) }),
        };
      },
    },
  };
  const modules = Module as typeof Module & { _load: (id: string, ...args: unknown[]) => unknown };
  const load = modules._load;
  t.mock.method(modules, "_load", function (this: typeof Module, id: string, ...args: unknown[]) {
    if (id === "server-only") return {};
    if (id === "@/lib/prisma") return { prisma };
    if (id === "@/lib/account-auth") return {
      getAccountFromRequest: async () => failure === "anonymous" ? null : { id: "test-user" },
    };
    return load.call(this, id, ...args);
  });
  const api = createRequire(import.meta.url)("../app/api/account/profile/route.ts") as typeof import("../app/api/account/profile/route");
  async function get(problem = "", status = 503, search = "") {
    failure = problem;
    requests = profileGets = reads = 0;
    const response = await api.GET(new Request("https://ecl.invalid/api/account/profile?view=profile" + search, {
      headers: { origin: problem === "origin" ? "https://elsewhere.invalid" : "https://ecl.invalid" },
    }));
    const body = await response.json();
    assert.equal(response.status, status, problem);
    if (problem !== "anonymous" && problem !== "legacy") assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.doesNotMatch(JSON.stringify(body), /owner-native-id|opaque-|not-public|synthetic-authorization|test-user/);
    if (status === 503) assert.equal(body.code, "CAPABILITY_UNAVAILABLE");
    return body;
  }
  const { profile } = await get("", 200);
  assert.equal(reads, 2);
  assert.equal(requests, 8);
  assert.equal(profile.kookVerifications, undefined);
  assert.equal(profile.id, subject.id);
  assert.equal(profile.currentRank, "GOLD");
  assert.equal(profile.lzyumiLastLookupAt, observedAt);
  assert.equal(profile.lzyumiRecentStat, null);
  assert.equal(profile.lzyumiRawProfile.data.length, 25);
  assert.equal(profile.lzyumiRawProfile.battleInfo.mapOneInfoList.length, 1);
  assert.equal(profile.lzyumiRawProfile.battleInfo.mapOneInfoList[0].winPoint, 0);
  const stats = profile.lzyumiRawProfile.battleInfo.mapOneInfoList[0];
  assert.equal(stats.type, "单双排");
  assert.equal(stats.total, 4);
  assert.equal(stats.rate, 75);
  const both = await get("two-ranks", 200);
  const flex = both.profile.lzyumiRawProfile.battleInfo.mapOneInfoList[1];
  assert.equal(flex.type, "灵活排位");
  assert.equal(flex.total, 0);
  assert.equal(flex.rate, undefined);
  assert.equal(profile.lzyumiRankedGames.soloGames.length, 20);
  assert.deepEqual(profile.lzyumiRankedGames.flexGames, []);
  const first = profile.lzyumiRankedGames.soloGames[0];
  assert.equal(first.kda, "3/2/1");
  assert.equal(first.isWin, 0);
  assert.equal(first.titleTime, "02-29 11:12");
  assert.equal(first.items.length, 7);

  for (const bad of ["wrong-binding", "unverified", "suspended", "anonymous", "origin"]) {
    await get(bad, bad === "anonymous" ? 401 : bad === "origin" ? 403 : 503);
    assert.equal(requests, 0);
  }
  await get("target", 503, "&playerId=other");
  assert.equal(requests, 0);
  for (const bad of ["tag", "ineligible", "wrong-audience"]) {
    await get(bad);
    assert.equal(requests, 1);
  }
  for (const bad of ["changed-account", "race", "earlier", "version-race", "changed-body", "mismatch", "rank", "source",
    "wrong-server", "other-reader", "moved", "partial", "age", "future", "stale", "invalid-tail",
    "missing", "redirect", "denied", "offline", "no-correlation", "wrong-correlation", "history-race"]) await get(bad);

  const proxy = process.env.NODE_USE_ENV_PROXY;
  try {
    process.env.NODE_USE_ENV_PROXY = "1";
    await get("proxy");
    assert.equal(requests, 0);
  } finally {
    if (proxy === undefined) delete process.env.NODE_USE_ENV_PROXY;
    else process.env.NODE_USE_ENV_PROXY = proxy;
  }
  process.env.ECL_FACTS_ORIGIN = "https://example.invalid";
  await get("invalid-origin");
  assert.equal(requests, 0);
  process.env.ECL_FACTS_ORIGIN = settings.ECL_FACTS_ORIGIN;
  process.env.ECL_FACTS_OWNER_READ = "unknown";
  await get("disabled");
  assert.equal(requests, 0);
  process.env.ECL_FACTS_OWNER_READ = "legacy";
  const normal = await get("legacy", 200);
  assert.equal(normal.profile.lzyumiRankedGames.soloGames[0].championId, "old-card");
  assert.equal(requests, 0);
});
