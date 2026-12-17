import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";
import { NextRequest } from "next/server";

test("isolated web reads stop before selecting players, issuing permits, claiming work or contacting a broker", async t => {
  const secret = "synthetic-test-authority";
  const env = {
    ECL_FACTS_COMPATIBILITY: "isolated", ECL_FACTS_SCHEDULED_SOURCE: "legacy",
    ECL_KOOK_BOT_SECRET: secret, ECL_JOB_SECRET: secret, VERCEL_ENV: "preview",
    ECL_FEATURE_FLAG_PROVIDER: "environment", CHINA_STATS_BROKER_ENABLED: "true",
    CHINA_STATS_BROKER_URL: "https://broker.invalid", CHINA_STATS_BROKER_SECRET: secret,
  };
  for (const [key, value] of Object.entries(env)) {
    const saved = process.env[key];
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
    process.env[key] = value;
  }
  const calls: string[] = [];
  const transport = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected transport"); });
  const targetProfileId = "00000000-0000-4000-8000-000000000001";
  const profile = { id: targetProfileId, riotName: "Sample", riotTag: "TEST", chinaServerId: 1 };
  const db = {
    accountProfile: {
      async findMany() { calls.push("list"); return [profile]; },
      async findUnique() { calls.push("profile"); return profile; },
    },
    lzyumiRefreshQueue: {
      async updateMany({ where }: { where: { status: string } }) {
        assert.deepEqual(where, { status: "FAILED" });
        calls.push("retry");
        return { count: 1 };
      },
    },
  };
  const authorized = (req: Request) => req.headers.has("x-synthetic-user");
  const modules = Module as typeof Module & { _load: (id: string, ...args: unknown[]) => unknown };
  const load = modules._load;
  const mock = t.mock.method(modules, "_load", function (this: typeof Module, id: string, ...args: unknown[]) {
    if (id === "server-only") return {};
    if (id === "next/cache") return { revalidatePath() {} };
    if (id === "@/lib/prisma") return { prisma: db };
    if (id === "@/lib/account-auth") return { getAccountFromRequest: async (req: Request) => authorized(req) ? { id: "owner" } : null };
    if (id === "@/lib/admin-session") return {
      authorizeAdminRequest: async (req: Request, options?: { mutation?: boolean }) => {
        if (req.method === "POST") assert.equal(options?.mutation, true);
        return { ok: authorized(req) };
      },
      adminAuthorizationFailure: () => new Response(null, { status: 401 }),
    };
    if (id === "@/lib/lzyumi-viewer-refresh-runtime") return { isLzyumiOwnerWorkerRefreshEnabled: () => false };
    if (id === "@/lib/lzyumi-refresh-observability") return { recordLzyumiOwnerRefreshEvent() {} };
    if (id === "@/lib/lzyumi-refresh-permit-runtime") return {
      readLzyumiRefreshPermitPolicy: () => ({}),
      async issueLzyumiRefreshPermit() { calls.push("permit"); return { status: "rejected", code: "OWNER_ONLY" }; },
    };
    if (id === "@/lib/lzyumi-refresh-queue") return {
      async enqueueDueLzyumiRefreshes() { calls.push("enqueue"); return 0; },
      async processLzyumiRefreshQueue() { calls.push("claim"); return []; },
      async getLzyumiRefreshQueueSnapshot() { calls.push("queue"); return {}; },
    };
    if (id === "@/lib/account-stats-refresh") return {
      LZYUMI_REFRESH_INTERVAL_MS: 12 * 3600_000,
      async refreshAccountProfileStats() { calls.push("refresh"); return { ok: true }; },
    };
    return load.call(this, id, ...args);
  });
  const requireLocal = createRequire(import.meta.url);
  function endpoint(path: string, method: "GET" | "POST" = "GET") {
    const route = requireLocal(`../app/api/${path.split("?")[0]}/route.ts`) as
      Record<string, (req: NextRequest) => Promise<Response>>;
    return async (authenticated = true) => route[method](new NextRequest("https://ecl.invalid/api/" + path, {
      method,
      headers: authenticated ? { "x-synthetic-user": "1", "x-ecl-job-secret": secret, "x-ecl-kook-secret": secret } : {},
      ...(method === "POST" && { body: JSON.stringify({
        targetProfileId, riotId: "Sample#TEST", areaId: 1, targetDate: "2026-12-01", dayWindow: 1,
      }) }),
    }));
  }
  const scheduled = [
    endpoint("account/refresh-stats", "POST"), endpoint("admin/refresh-lzyumi", "POST"),
    endpoint("jobs/refresh-lzyumi-profiles"), endpoint("jobs/refresh-lzyumi-profiles", "POST"),
    endpoint("admin/lzyumi-refresh-queue", "POST"),
  ];
  const inspectQueue = endpoint("admin/lzyumi-refresh-queue");
  const protectedReads = [
    endpoint("hub/lzyumi-refresh-permits", "POST"), endpoint("hub/debug-filters"),
    endpoint("lzyumi-sign?type=profile-refresh"), endpoint("lzyumi-proxy"),
    endpoint("lzyumi/lookup", "POST"), endpoint("lzyumi/latest-match", "POST"), endpoint("lzyumi/match-detail", "POST"),
    endpoint("admin/players-for-refresh"), endpoint("kook/refresh-players"),
  ];
  const publicReads = [
    endpoint("lzyumi/health"), endpoint("lzyumi-sign?nickname=Sample"),
    endpoint("lzyumi-sign?type=recent&openId=sample"), endpoint("lzyumi-sign?type=detail&openId=sample&gameId=example"),
  ];
  const finder = endpoint("admin/game-finder/search", "POST");
  const preview = endpoint("preview/game-finder/search", "POST");
  mock.mock.restore();

  for (const send of [...scheduled, ...protectedReads, finder, inspectQueue]) assert.equal((await send(false)).status, 401);
  assert.equal((await inspectQueue()).status, 200);
  assert.deepEqual(calls.splice(0), ["queue"]);
  process.env.VERCEL_ENV = "development";
  assert.equal((await preview()).status, 404);
  process.env.VERCEL_ENV = "preview";
  for (const send of [finder, preview]) {
    const response = await send();
    assert.equal(response.status, 503);
    assert.match(response.headers.get("cache-control") ?? "", /private, no-store/);
    assert.deepEqual(await response.json(), { message: "Custom game discovery is unavailable." });
  }
  for (const send of [...protectedReads, ...publicReads, ...scheduled]) {
    const response = await send();
    assert.equal(response.status, 503);
    assert.match(response.headers.get("cache-control") ?? "", /private, no-store/);
    assert.equal((await response.json()).code, "CAPABILITY_UNAVAILABLE");
  }
  delete process.env.ECL_FACTS_SCHEDULED_SOURCE;
  for (const send of scheduled) assert.equal((await send()).status, 503);
  process.env.ECL_FACTS_SCHEDULED_SOURCE = "typo";
  for (const send of scheduled) assert.equal((await send()).status, 503);
  assert.deepEqual(calls, []);

  // Keep verified work available during isolation and ordinary work available after rollback.
  for (const isolated of [true, false]) {
    if (isolated) process.env.ECL_FACTS_SCHEDULED_SOURCE = "verified";
    else {
      delete process.env.ECL_FACTS_SCHEDULED_SOURCE;
      delete process.env.ECL_FACTS_COMPATIBILITY;
    }
    for (const send of scheduled) assert.equal((await send()).status, 200);
    assert.deepEqual(calls.splice(0), ["profile", "refresh", "list", "refresh",
      "enqueue", "claim", "queue", "enqueue", "claim", "queue", "retry", "queue"]);
  }
  assert.equal(transport.mock.callCount(), 0);
});
