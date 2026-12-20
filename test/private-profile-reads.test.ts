import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";

import { prisma } from "../lib/prisma";
import { installSyntheticAdminSession } from "./admin-auth-test-helpers";

const site = "http://localhost";
const target = "00000000-0000-4000-8000-000000000022";
const sameSite = { origin: site, "sec-fetch-site": "same-origin" };
const load = createRequire(import.meta.url);
type Handler = (request: Request) => Promise<Response>;

async function check(handler: Handler, path: string, status: number, headers = {}, method = "GET") {
  const response = await handler(new Request(site + path, { method, headers }));
  assert.equal(response.status, status, path);
  assert.equal(response.headers.get("cache-control"), "private, no-store", path);
  return response.json();
}

test("profile views and job status stay scoped to the current session", async t => {
  let authenticated = true;
  let authCalls = 0;
  let dbCalls = 0;
  let jobCalls = 0;
  const modules = Module as typeof Module & { _load: (id: string, ...args: unknown[]) => unknown };
  const requireModule = modules._load;
  const inspect = async ({ requesterUserId, targetProfileId }: { requesterUserId: string; targetProfileId?: string }) => {
    jobCalls++;
    assert.equal(requesterUserId, "session-account");
    if (targetProfileId) assert.equal(targetProfileId, target);
    return { status: "ready", targetProfileId: targetProfileId ?? "self" };
  };
  t.mock.method(modules, "_load", function (this: typeof Module, id: string, ...args: unknown[]) {
    if (id === "server-only") return {};
    if (id === "@/lib/account-auth") return {
      async getAccountFromRequest() {
        authCalls++;
        return authenticated ? { id: "session-account" } : null;
      },
    };
    if (id === "@/lib/lzyumi-owner-refresh-runtime") return {
      readLzyumiOwnerRefreshPolicy: () => ({}), inspectLzyumiOwnerRefresh: inspect,
    };
    if (id === "@/lib/lzyumi-viewer-refresh-runtime") return {
      readLzyumiViewerRefreshPolicy: () => ({}), inspectLzyumiViewerRefresh: inspect,
    };
    return requireModule.call(this, id, ...args);
  });
  const original = prisma.accountProfile.findUnique;
  t.after(() => { prisma.accountProfile.findUnique = original; });
  prisma.accountProfile.findUnique = (async ({ where, select }: {
    where: unknown; select: Record<string, unknown>;
  }) => {
    dbCalls++;
    assert.deepEqual(where, { userId: "session-account" });
    if (Object.keys(select).length === 3) {
      assert.deepEqual(select, { id: true, accountStatus: true, verificationStatus: true });
      return { id: "self", accountStatus: "ACTIVE", verificationStatus: "VERIFIED" };
    }
    return null;
  }) as unknown as typeof original;
  const profile = load("../app/api/account/profile/route.ts");
  const bootstrap = load("../app/api/account/profile/bootstrap/route.ts");
  const owner = load("../app/api/hub/lzyumi-owner-refresh-jobs/route.ts");
  const viewer = load("../app/api/hub/lzyumi-viewer-refresh-jobs/route.ts");
  const viewPath = "/api/account/profile?view=profile";
  const bootstrapPath = "/api/account/profile/bootstrap";
  const ownerPath = "/api/hub/lzyumi-owner-refresh-jobs";
  const viewerPath = "/api/hub/lzyumi-viewer-refresh-jobs?targetProfileId=" + target;
  const reads: [Handler, string][] = [
    [profile.GET, viewPath], [bootstrap.GET, bootstrapPath], [owner.GET, ownerPath], [viewer.GET, viewerPath],
  ];
  for (const headers of [{ origin: "https://foreign.invalid" }, { "sec-fetch-site": "cross-site" },
    { origin: "null" }, { ...sameSite, "sec-fetch-site": "same-site" }]) {
    for (const [handler, path] of reads) await check(handler, path, 403, headers);
    await check(owner.POST, ownerPath, 403, headers, "POST");
    await check(viewer.POST, viewerPath, 403, headers, "POST");
  }
  assert.equal(authCalls, 0);
  await check(profile.GET, viewPath + "&view=settings", 400);
  await check(profile.GET, "/api/account/profile?view=unknown", 400);
  await check(owner.GET, ownerPath + "?targetProfileId=" + target, 400);
  await check(viewer.GET, viewerPath + "&targetProfileId=" + target, 400);
  assert.equal(dbCalls + jobCalls, 0);

  for (const view of ["profile", "application", "settings", "reporter"]) {
    assert.deepEqual(await check(profile.GET, "/api/account/profile?view=" + view, 200, sameSite), { profile: null });
  }
  assert.deepEqual(await check(bootstrap.GET, bootstrapPath, 200), {
    profile: { id: "self", accountStatus: "ACTIVE", verificationStatus: "VERIFIED" },
  });
  assert.equal((await check(owner.GET, ownerPath, 200)).targetProfileId, "self");
  assert.equal((await check(viewer.GET, viewerPath, 200, sameSite)).targetProfileId, target);
  authenticated = false;
  for (const [handler, path] of reads) await check(handler, path, 401, sameSite);
  assert.equal(dbCalls, 5);
  assert.equal(jobCalls, 2);
});

test("admin reads require a current session and never expose cached responses", async t => {
  const session = await installSyntheticAdminSession();
  t.after(() => session.restore());
  const list = load("../app/api/admin/players-for-refresh/route.ts");
  const queue = load("../app/api/admin/lzyumi-refresh-queue/route.ts");
  const oldList = prisma.accountProfile.findMany;
  const oldFailed = prisma.lzyumiRefreshQueue.findMany;
  const oldCount = prisma.lzyumiRefreshQueue.count;
  let reads = 0;
  t.after(() => {
    prisma.accountProfile.findMany = oldList;
    prisma.lzyumiRefreshQueue.findMany = oldFailed;
    prisma.lzyumiRefreshQueue.count = oldCount;
  });
  prisma.accountProfile.findMany = (async () => { reads++; return []; }) as typeof oldList;
  prisma.lzyumiRefreshQueue.findMany = (async () => { reads++; return []; }) as typeof oldFailed;
  prisma.lzyumiRefreshQueue.count = (async () => { reads++; return 0; }) as typeof oldCount;
  const routes: [Handler, string][] = [
    [list.GET, "/api/admin/players-for-refresh"], [queue.GET, "/api/admin/lzyumi-refresh-queue"],
  ];
  for (const [handler, path] of routes) {
    await check(handler, path, 401);
    await check(handler, path, 403, { ...session.readHeaders, origin: "https://foreign.invalid" });
    await check(handler, path, 403, { ...session.readHeaders, "sec-fetch-site": "cross-site" });
  }
  assert.equal(reads, 0);
  for (const [handler, path] of routes) await check(handler, path, 200, session.readHeaders);
  prisma.adminSession.findUnique = (async () => null) as typeof prisma.adminSession.findUnique;
  for (const [handler, path] of routes) await check(handler, path, 401, session.readHeaders);
  assert.equal(reads, 4);
});
