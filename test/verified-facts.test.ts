import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";
import client from "../report-engine/verified-facts.cjs";

function configure(t: import("node:test").TestContext, key: string, value: string) {
  const old = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  });
}

test("a scheduled refresh replaces one coherent snapshot only through an independently bound player", async t => {
  const account = { id: "profile", openId: "local-only", riotName: "Synthetic", riotTag: "TEST",
    chinaServerId: 31, lzyumiLastLookupAt: null };
  const link = client.bindingKey({ ...account, profileId: account.id });
  // Next replaces the server-only marker with an empty module in its server build.
  const modules = Module as typeof Module & { _load: (id: string, ...args: unknown[]) => unknown };
  const load = modules._load;
  const marker = t.mock.method(modules, "_load", function (this: typeof Module, id: string, ...args: unknown[]) {
    return id === "server-only" ? {} : load.call(this, id, ...args);
  });
  const { readVerifiedReplacement } = createRequire(import.meta.url)("../lib/verified-refresh.ts") as typeof import("../lib/verified-refresh");
  marker.mock.restore();
  configure(t, "NODE_ENV", "test");
  configure(t, "ECL_FACTS_BINDINGS", JSON.stringify({ [link]: "uid-001" }));
  configure(t, "ECL_FACTS_ORIGIN", "https://facts.invalid");
  configure(t, "ECL_FACTS_TOKEN", "x".repeat(40));
  const time = new Date(Date.now() - 10_000);
  const profile = "/v1/players/uid-001";
  const transport = t.mock.method(globalThis, "fetch", async (input: string, options: RequestInit) => {
    assert.doesNotMatch(String(options.body), /local-only|Synthetic/);
    const url = new URL(input);
    if (url.pathname === "/v1/lookups") {
      const { queue, sections } = JSON.parse(String(options.body));
      return Response.json({
        id: queue, state: "complete", retryAfterMs: 0,
        sections: sections.map((section: string) => ({
          section, outcome: "ready", version: 1,
          href: section === "profile" ? profile : profile + "/history?queue=" + queue,
        })),
      });
    }
    const queue = url.searchParams.get("queue");
    return Response.json({
      source: "approved", transport: "direct",
      schemaVersion: "1", availability: "available", completeness: "complete", visibility: "ecl",
      observedAt: time.toISOString(), freshness: "fresh", id: "uid-001", version: 1,
      section: queue ? "history" : "profile", coverage: { queue: queue ?? "all", observed: 1, total: 1 },
      data: { verified: true, server: "super", ...(queue ? {
        playerId: "uid-001", games: [{ id: "game-" + queue, queue, champion: "Example", won: false }],
      } : {
        riotId: "Synthetic#TEST",
        ranks: ["solo", "flex"].map(queue => ({ queue, tier: "GOLD", wins: 1, losses: 1, lp: 0 })),
      }) },
    });
  });
  configure(t, "ECL_FACTS_SOURCE", "synthetic");
  configure(t, "ECL_FACTS_TRANSPORT", "fixture");
  await assert.rejects(readVerifiedReplacement(account), { code: "configuration" });
  assert.equal(transport.mock.callCount(), 0);
  configure(t, "ECL_FACTS_SOURCE", "approved");
  configure(t, "ECL_FACTS_TRANSPORT", "direct");
  const snapshot = await readVerifiedReplacement(account);
  assert.ok(snapshot);
  assert.equal(snapshot.fetchedAt.valueOf(), time.valueOf());
  assert.equal(snapshot.identity.openId, account.openId);
  assert.equal(snapshot.rankedGames.soloGames[0].isWin, 0);
  assert.equal(snapshot.rankedGames.flexGames[0].championId, "Example");
  assert.equal(snapshot.recentStat, null);
  await assert.rejects(readVerifiedReplacement({ ...account, openId: "moved" }), { code: "identity_mismatch" });
  assert.equal(transport.mock.callCount(), 5);
});

test("an isolated report never turns missing custom evidence into a new lookup or submission", async t => {
  configure(t, "ECL_REPORT_ENGINE_SECRET", "synthetic-authority");
  configure(t, "ECL_FACTS_COMPATIBILITY", "isolated");
  let completed = false;
  const fake = {
    inhouseSession: {
      findFirst: async ({ where }: {where: {status: unknown}}) => {
        if (where.status === "COMPLETED") return completed ? { id: "done", gameLabel: "Test" } : null;
        return { id: "pending", players: [{ kookUserId: "member", profileId: "account" }] };
      },
    },
    accountProfile: {
      findUnique: async () => ({ id: "account", riotName: "Example", riotTag: "TEST", chinaServerId: 1 }),
    },
  };
  const shared = globalThis as typeof globalThis & {prisma?: unknown};
  const previous = shared.prisma;
  shared.prisma = fake;
  t.after(() => { if (previous) shared.prisma = previous; else delete shared.prisma; });
  const api = createRequire(import.meta.url)("../app/api/kook/inhouse/report/route.ts");
  const transport = t.mock.method(globalThis, "fetch", () => { throw new Error("no external read expected"); });
  const submit = (rawMatchData?: object, approved = true) => api.POST(new Request("https://ecl.invalid/", {
    method: "POST",
    headers: approved ? { "x-ecl-report-engine-secret": "synthetic-authority" } : {},
    body: JSON.stringify({ sessionId: "session", reporterKookUserId: "member", rawMatchData }),
  }));
  assert.equal((await submit(undefined, false)).status, 401);
  for (const evidence of [undefined, { profile: { battleInfo: { openId: "bound" } }, gameId: "game", detail: { data: {} } }]) {
    const response = await submit(evidence);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, "CAPABILITY_UNAVAILABLE");
    assert.match(response.headers.get("cache-control"), /private, no-store/);
  }
  completed = true;
  assert.equal((await (await submit()).json()).status, "ALREADY_REPORTED");
  assert.equal(transport.mock.callCount(), 0);
});
