import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";

test("KOOK report isolation preserves authorization, completed receipts and legacy replay", async t => {
  for (const [key, value] of Object.entries({
    ECL_FACTS_COMPATIBILITY: "isolated",
    ECL_REPORT_ENGINE_SECRET: "synthetic-authority",
    INHOUSE_REPORT_REQUIRED_MATCHES: "8",
  })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }

  const players = Array.from({ length: 10 }, (_, i) => ({
    id: `slot-${i}`, playerId: `player-${i}`, profileId: `profile-${i}`, kookUserId: `member-${i}`,
    displayName: `Player ${i}`, riotName: `Example${i}`, riotTag: "TEST", side: i < 5 ? "BLUE" : "RED",
  }));
  const profiles = players.map((p, i) => ({ ...p, id: p.profileId, openId: `subject-${i}`, chinaServerId: 1 }));
  const roster = profiles.map((p, i) => ({
    nickNameStr: p.riotName + "#TEST", openIdNow: p.openId, translateAreaId: 1,
    win: i < 5 ? "Win" : "Fail", teamId: i < 5 ? "100" : "200", scoreInfo: "1/1/1",
    detailChampionId: String(i + 1),
  }));
  const reporter = players[0].kookUserId;
  const gameId = "synthetic-game";
  const board = {
    gameId, gameType: "CUSTOM_GAME", gameMode: "CLASSIC", wgBattleDetailInfo: roster,
    teamDetails: [{ teamId: "100", win: "Win" }, { teamId: "200", win: "Fail" }],
  };
  const evidence = {
    profile: { code: 1, battleInfo: { openId: profiles[0].openId, nameInfoNew: roster[0].nickNameStr, areaId: 1 } },
    gameId, game: { gameId }, detail: { code: 1, data: board },
  };
  const session = {
    id: "session", status: "ASSIGNED", createdAt: new Date(), players,
    reportRawJson: {
      source: "kook-report-preview",
      pendingConfirmation: { reporterKookUserId: reporter, gameId, createdAt: new Date().toISOString(), rawMatchData: evidence },
    },
  };
  const writes = { transactions: 0, locks: 0, matches: 0, games: 0, stats: 0, ratings: 0, completions: 0, jobs: 0 };
  const initial = { ...writes };
  const tx = {
    $queryRaw: async () => { writes.locks++; return [{ lockAcquired: 1 }]; },
    inhouseSession: {
      findUnique: async ({ where }: { where: { id?: string } }) => where.id === session.id ? session : null,
      update: async ({ data }: { data: object }) => { writes.completions++; Object.assign(session, data); },
    },
    team: { upsert: async ({ where }: { where: { name: string } }) => ({ id: where.name }) },
    match: { create: async () => { writes.matches++; return { id: "match" }; } },
    matchGame: { create: async ({ data }: { data: object }) => { writes.games++; return { ...data, id: "game" }; } },
    matchGamePlayerStat: {
      findMany: async () => [], findFirst: async () => null, count: async () => 0,
      create: async () => { writes.stats++; },
    },
    player: {
      findMany: async () => players.map(p => ({ ...p, id: p.playerId, elo: 1000, winStreak: 0, lossStreak: 0 })),
      update: async () => { writes.ratings++; },
    },
  };
  const db = {
    inhouseSession: {
      findFirst: async ({ where }: { where: { status: unknown } }) =>
        where.status === "COMPLETED" && session.status !== "COMPLETED" ? null : session,
      findMany: async ({ where }: { where: { status: unknown } }) => where.status === "COMPLETED" ? [] : [session],
      findUnique: async () => null,
    },
    accountProfile: {
      findUnique: async () => profiles[0], findFirst: async () => profiles[0], findMany: async () => profiles,
    },
    $queryRaw: async () => [],
    $transaction: async (run: (transaction: typeof tx) => Promise<unknown>) => {
      writes.transactions++;
      return run(tx);
    },
  };
  const transport = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected upstream request"); });
  const queue = async () => { writes.jobs++; };
  const modules = Module as typeof Module & { _load: (id: string, ...args: unknown[]) => unknown };
  const load = modules._load;
  const mock = t.mock.method(modules, "_load", function (this: typeof Module, id: string, ...args: unknown[]) {
    if (id === "@/lib/prisma") return { prisma: db };
    if (id === "@/lib/inhouse-report-jobs") return { enqueueInhouseReportJob: queue, queueInhouseReportConfirmation: queue };
    if (id === "@/lib/inhouse-read-cache") return { invalidateInhouseReadCache() {} };
    if (id === "@/lib/champion-stats-cache") return { invalidateChampionStatsCache() {} };
    if (id === "next/cache") return { revalidatePath() {} };
    if (id === "server-only") return {};
    return load.call(this, id, ...args);
  });
  const requireLocal = createRequire(import.meta.url);
  const { POST } = requireLocal("../app/api/kook/inhouse/report/route.ts") as typeof import("../app/api/kook/inhouse/report/route");
  const { formatReportPreviewMessage, submitPendingReportMessage } =
    requireLocal("../lib/kook-commands.ts") as typeof import("../lib/kook-commands");
  mock.mock.restore();

  function submit(rawMatchData?: object, overrides = {}, authorized = true) {
    return POST(new Request("https://ecl.invalid/", {
      method: "POST", headers: authorized ? { "x-ecl-report-engine-secret": "synthetic-authority" } : {},
      body: JSON.stringify({ reporterKookUserId: reporter, sessionId: session.id, rawMatchData, ...overrides }),
    }));
  }
  const withBoard = (data: object) => ({ ...evidence, detail: { code: 1, data: { ...board, ...data } } });
  assert.equal((await submit(evidence, {}, false)).status, 401);
  assert.equal((await submit(evidence, { reporterKookUserId: "other" })).status, 404);
  for (const [name, sample] of Object.entries({
    missing: undefined,
    incomplete: { ...evidence, detail: { data: {} } },
    ranked: withBoard({ gameType: "MATCHED_GAME", queueId: 420 }),
    wrong: withBoard({ gameId: "other" }),
    withdrawn: withBoard({ private: true }),
    ambiguous: withBoard({ wgBattleDetailInfo: [...roster.slice(0, 9), roster[8]] }),
    noMatch: withBoard({ wgBattleDetailInfo: roster.map(p => ({ ...p, translateAreaId: 31 })) }),
    outage: { ...evidence, detail: { code: 7, data: null } },
    complete: evidence,
  })) {
    const response = await submit(sample);
    assert.equal(response.status, 503, name);
    assert.match(response.headers.get("cache-control") ?? "", /private, no-store/);
    assert.equal((await response.json()).code, "CAPABILITY_UNAVAILABLE");
  }
  assert.equal((await submit(evidence, { adminOverride: true })).status, 503);
  assert.match(await formatReportPreviewMessage(reporter), /unavailable/);
  assert.match(await submitPendingReportMessage(reporter), /unavailable/);
  assert.deepEqual(writes, initial);

  // Exercise the complete default path, including the transaction callback, with in-memory stores.
  delete process.env.ECL_FACTS_COMPATIBILITY;
  assert.match(await formatReportPreviewMessage(reporter), /!yes/);
  assert.match(await submitPendingReportMessage(reporter), /Confirmation received/);
  const accepted = await submit(evidence);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).status, "INGESTED");
  for (const mode of ["legacy", "isolated"]) {
    process.env.ECL_FACTS_COMPATIBILITY = mode;
    assert.equal((await submit(evidence, {}, false)).status, 401);
    const replay = await submit(evidence);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).status, "ALREADY_REPORTED");
  }
  assert.deepEqual(writes, { transactions: 1, locks: 1, matches: 1, games: 1, stats: 10, ratings: 10, completions: 1, jobs: 1 });
  assert.equal(transport.mock.callCount(), 0);
});
