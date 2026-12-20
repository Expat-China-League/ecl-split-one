import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";
import { NextRequest } from "next/server";

test("isolated profile submissions preserve stored snapshots until compatibility is restored", async t => {
  const secret = "synthetic-authority";
  for (const key of ["ECL_FACTS_COMPATIBILITY", "ECL_FACTS_SCHEDULED_SOURCE", "ECL_KOOK_BOT_SECRET"]) {
    const saved = process.env[key];
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
  }
  process.env.ECL_KOOK_BOT_SECRET = secret;
  const profile = {
    id: "00000000-0000-4000-8000-000000000001", riotName: "Sample", riotTag: "TEST",
    openId: "synthetic-player", chinaServerId: 1, lzyumiLastLookupAt: null,
    lzyumiRawProfile: null, lzyumiRankedGames: null, lzyumiRecentStat: null,
  };
  const payload = {
    profileId: profile.id, targetProfileId: profile.id, expectedLastLookupAt: null,
    rawProfile: { code: 1, data: [], battleInfo: {
      nameInfoNew: "Sample#TEST", areaId: 1, openId: profile.openId, mapOneInfoList: [],
    } },
    soloResponse: { code: 1, data: [] }, flexResponse: { code: 1, data: [] },
    soloGames: [], flexGames: [], recentStat: { status: "unavailable", reason: "not-found" },
  };
  let reads = 0, writes = 0, revalidated = 0, workerRequired = false;
  async function read() { reads++; return { ...profile }; }
  const db = { accountProfile: {
    findFirst: read, findUnique: read,
    async updateMany({ where }: { where: typeof profile }) {
      assert.equal(where.id, profile.id);
      assert.equal(where.openId, profile.openId);
      assert.equal(where.lzyumiLastLookupAt, null);
      writes++;
      return { count: 1 };
    },
  } };
  const transport = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected transport"); });
  const modules = Module as typeof Module & { _load: (id: string, ...args: unknown[]) => unknown };
  const load = modules._load;
  const mocks = t.mock.method(modules, "_load", function (this: typeof Module, id: string, ...args: unknown[]) {
    if (id === "server-only") return {};
    if (id === "next/cache") return { revalidatePath() { revalidated++; } };
    if (id === "@/lib/prisma") return { prisma: db };
    if (id === "@/lib/account-auth") return {
      getAccountFromRequest: async (req: Request) => req.headers.has("x-test-owner") ? { id: "owner" } : null,
    };
    if (id === "@/lib/admin-session") return {
      authorizeAdminRequest: async (req: Request, options: { mutation: boolean }) => {
        assert.equal(options.mutation, true);
        return { ok: req.headers.has("x-test-admin") };
      },
      adminAuthorizationFailure: () => new Response(null, { status: 401 }),
    };
    if (id === "@/lib/lzyumi-viewer-refresh-runtime") return {
      isLzyumiOwnerWorkerRefreshEnabled: () => workerRequired,
    };
    return load.call(this, id, ...args);
  });
  const local = createRequire(import.meta.url);
  function endpoint(path: string, header: string) {
    const { POST } = local(`../app/api/${path}/route.ts`) as { POST: (req: NextRequest) => Promise<Response> };
    return async (body: unknown = payload, authorized = true) => {
      const req = new NextRequest("https://example.invalid/api/" + path, {
        method: "POST", body: JSON.stringify(body), headers: authorized ? { [header]: secret } : {},
      });
      const response = await POST(req);
      if ([401, 503].includes(response.status)) assert.equal(req.bodyUsed, false, path);
      return response;
    };
  }
  const owner = endpoint("hub/refresh-my-profile", "x-test-owner");
  const submitters = [owner, endpoint("admin/save-lzyumi", "x-test-admin"),
    endpoint("kook/save-player-stats", "x-ecl-kook-secret")];
  mocks.mock.restore();

  for (const mode of ["isolated", "unknown"]) {
    process.env.ECL_FACTS_COMPATIBILITY = mode;
    for (const submit of submitters) {
      assert.equal((await submit(payload, false)).status, 401);
      for (const source of ["legacy", "verified"]) {
        process.env.ECL_FACTS_SCHEDULED_SOURCE = source;
        const held = await submit();
        assert.equal(held.status, 503);
        assert.equal(held.headers.get("cache-control"), "private, no-store");
        assert.equal((await held.json()).code, "CAPABILITY_UNAVAILABLE");
      }
    }
  }
  process.env.ECL_FACTS_COMPATIBILITY = "isolated";
  workerRequired = true;
  const required = await owner();
  assert.equal(required.status, 409);
  assert.equal((await required.json()).code, "OWNER_WORKER_REFRESH_REQUIRED");
  workerRequired = false;
  assert.deepEqual([reads, writes, revalidated], [0, 0, 0]);

  delete process.env.ECL_FACTS_COMPATIBILITY;
  delete process.env.ECL_FACTS_SCHEDULED_SOURCE;
  const mismatch = { ...payload, rawProfile: { ...payload.rawProfile,
    battleInfo: { ...payload.rawProfile.battleInfo, areaId: 31 },
  } };
  for (const submit of submitters) assert.equal((await submit(mismatch)).status, 409);
  assert.deepEqual([reads, writes, revalidated], [3, 0, 0]);
  for (const submit of submitters) {
    const restored = await submit();
    assert.equal(restored.status, 200);
    assert.equal((await restored.json()).ok, true);
  }
  assert.deepEqual([reads, writes, revalidated], [6, 3, 1]);
  assert.equal(transport.mock.callCount(), 0);
});
