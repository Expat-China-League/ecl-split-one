import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";
import { NextRequest } from "next/server";

test("isolated Hub reports use membership-scoped receipts and leave queued reports for recovery", async t => {
  const secret = "synthetic-authority";
  for (const [key, value] of Object.entries({
    ECL_FACTS_COMPATIBILITY: "isolated", ECL_FACTS_SCHEDULED_SOURCE: "verified",
    ECL_KOOK_BOT_SECRET: secret, ECL_JOB_SECRET: secret,
  })) {
    const saved = process.env[key];
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
    process.env[key] = value;
  }
  let polls = 0;
  const job = {
    id: "pending", sessionId: "open", requestedByKookId: "participant",
    status: "CONFIRM_PENDING", attempts: 1, rawMatchData: { gameId: "example" },
    session: { id: "open", createdAt: new Date(), gameLabel: "Fixture" },
  };
  const before = structuredClone(job);
  const db = {
    accountProfile: {
      async findUnique({ where }: { where: { userId: string } }) {
        return { kookId: where.userId === "unlinked" ? null : where.userId };
      },
    },
    inhouseSession: {
      async findFirst({ where }: { where: { id: string; status: string; players: { some: { kookUserId: string } } } }) {
        assert.equal(where.status, "COMPLETED");
        return where.id === "done" && where.players.some.kookUserId === "participant"
          ? { id: "done", gameLabel: "Fixture", matchId: "saved", matchGameId: "game", lzyumiGameId: "example" }
          : null;
      },
    },
    inhouseReportJob: {
      async findFirst() { polls++; return job; },
      async findUniqueOrThrow() { return job; },
      async updateMany({ where, data }: {
        where: { id: string; status: string }; data: { status: string; attempts?: { increment: number } };
      }) {
        assert.deepEqual(where, { id: job.id, status: job.status });
        job.status = data.status;
        job.attempts += data.attempts?.increment ?? 0;
        return { count: 1 };
      },
    },
  };
  const transport = t.mock.method(globalThis, "fetch", async () => Response.json({ status: "forwarded" }));
  const modules = Module as typeof Module & { _load: (id: string, ...args: unknown[]) => unknown };
  const load = modules._load;
  const mock = t.mock.method(modules, "_load", function (this: typeof Module, id: string, ...args: unknown[]) {
    if (id === "@/lib/prisma") return { prisma: db };
    if (id === "@/lib/account-auth") return {
      getAccountFromRequest: async (req: Request) => {
        const user = req.headers.get("x-example-user");
        return user ? { id: user } : null;
      },
    };
    return load.call(this, id, ...args);
  });
  const local = createRequire(import.meta.url);
  const hub = local("../app/api/hub/report-match/route.ts") as typeof import("../app/api/hub/report-match/route");
  const worker = local("../app/api/jobs/inhouse-report/route.ts") as typeof import("../app/api/jobs/inhouse-report/route");
  mock.mock.restore();

  function submit(user: string, sessionId: string) {
    return hub.POST(new NextRequest("https://example.invalid/", {
      method: "POST", headers: { "x-example-user": user },
      body: JSON.stringify({
        sessionId, rawMatchData: job.rawMatchData, adminOverride: true, reporterKookUserId: "participant",
      }),
    }));
  }
  const headers = { "x-ecl-job-secret": secret };
  const poll = () => worker.GET(new Request("https://example.invalid/", { headers }));
  const retry = () => worker.POST(new Request("https://example.invalid/", {
    method: "POST", headers, body: JSON.stringify({ jobId: job.id, status: "CONFIRM_RETRY" }),
  }));
  assert.equal((await worker.GET(new Request("https://example.invalid/"))).status, 401);
  assert.equal((await submit("", "done")).status, 401);
  assert.equal((await submit("unlinked", "done")).status, 400);
  for (const mode of ["isolated", "unrecognized"]) {
    process.env.ECL_FACTS_COMPATIBILITY = mode;
    for (const response of [await poll(), await submit("participant", "open"), await submit("other", "done")]) {
      assert.equal(response.status, 503);
      assert.match(response.headers.get("cache-control") ?? "", /private, no-store/);
      assert.equal((await response.json()).code, "CAPABILITY_UNAVAILABLE");
    }
    const receipt = await submit("participant", "done");
    assert.equal(receipt.status, 200);
    assert.match(receipt.headers.get("cache-control") ?? "", /private, no-store/);
    assert.equal((await receipt.json()).status, "ALREADY_REPORTED");
  }
  assert.equal(polls, 0);
  assert.equal(transport.mock.callCount(), 0);
  assert.deepEqual(job, before);

  delete process.env.ECL_FACTS_COMPATIBILITY;
  assert.equal((await (await submit("participant", "open")).json()).status, "forwarded");
  assert.equal(transport.mock.callCount(), 1);
  assert.equal((await (await poll()).json()).job.action, "CONFIRM");
  assert.equal(job.status, "CONFIRM_PROCESSING");
  assert.equal(job.attempts, 2);
  // An existing claim can still return to the queue. Further claims must wait.
  process.env.ECL_FACTS_COMPATIBILITY = "isolated";
  assert.equal((await retry()).status, 200);
  assert.equal(job.status, "CONFIRM_PENDING");
  assert.equal((await poll()).status, 503);
  assert.equal(polls, 1);
  assert.equal(job.attempts, 2);
});
