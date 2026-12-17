import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";
import { DeferredVerifiedRead } from "../lib/verified-refresh-budget";

test("scheduled deferral reuses an attempt across claims and leaves unstarted rows alone", async t => {
  const initial = new Date("2026-12-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: initial });
  const previous = process.env.ECL_FACTS_SCHEDULED_SOURCE;
  process.env.ECL_FACTS_SCHEDULED_SOURCE = "verified";
  t.after(() => {
    if (previous === undefined) delete process.env.ECL_FACTS_SCHEDULED_SOURCE;
    else process.env.ECL_FACTS_SCHEDULED_SOURCE = previous;
  });
  const profile = {
    id: "first", displayName: "Example", riotName: "Example", riotTag: "TEST",
    openId: "test-link", chinaServerId: 31, lzyumiLastLookupAt: null as Date | null,
  };
  const row = {
    id: "queued", profile, status: "PENDING", attemptCount: 1, lastSuccessAt: null as Date | null,
    nextAttemptAt: initial, lastAttemptAt: null as Date | null, updatedAt: initial,
  };
  const second = { ...row, id: "untouched", profile: { ...profile, id: "second" } };
  const db = {
    lzyumiRefreshQueue: {
      findMany: async ({ where, take }: { where: { status: { in: string[] } }; take: number }) => {
        const available = row.status === "PENDING" ? [row, second] : [row];
        return structuredClone(available.filter(r => where.status.in.includes(r.status)).slice(0, take));
      },
      updateMany: async ({ where, data }: { where: Partial<typeof row>; data: Partial<typeof row> }) => {
        if (!where.id) return { count: 0 };
        assert.equal(where.id, row.id);
        assert.equal(where.status, row.status);
        if (where.lastAttemptAt) assert.deepEqual(where.lastAttemptAt, row.lastAttemptAt);
        Object.assign(row, data, { updatedAt: new Date() });
        return { count: 1 };
      },
    },
  };
  const attempts: string[] = [];
  const refresh = async (_: unknown, { attempt }: { attempt: { key: string } }) => {
    assert.equal(row.status, "VERIFYING");
    attempts.push(attempt.key);
    if (attempts.length === 1) {
      t.mock.timers.tick(90_000);
      throw new DeferredVerifiedRead(new Date(Date.now() + 1500));
    }
    return { ok: true, skipped: true, reason: "concurrent-refresh" };
  };
  const modules = Module as typeof Module & { _load: (id: string, ...args: unknown[]) => unknown };
  const load = modules._load;
  t.mock.method(modules, "_load", function (this: typeof Module, id: string, ...args: unknown[]) {
    if (id === "@/lib/prisma") return { prisma: db };
    if (id === "@/lib/account-stats-refresh") {
      return { refreshAccountProfileStats: refresh, LZYUMI_REFRESH_INTERVAL_MS: 12 * 3600_000 };
    }
    return load.call(this, id, ...args);
  });
  const { processLzyumiRefreshQueue, verifiedAttemptKey } = createRequire(import.meta.url)(
    "../lib/lzyumi-refresh-queue.ts",
  ) as typeof import("../lib/lzyumi-refresh-queue");
  const pending = await processLzyumiRefreshQueue(2);
  assert.equal(pending.length, 1);
  assert.ok("pending" in pending[0] && pending[0].pending);
  assert.equal(row.status, "WAITING");
  assert.equal(second.status, "PENDING");
  assert.equal(row.nextAttemptAt.getTime(), Date.now() + 1500);
  assert.equal(row.attemptCount, 1);
  t.mock.timers.tick(1500);
  await processLzyumiRefreshQueue(2);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1], attempts[0]);
  assert.notEqual(verifiedAttemptKey({ ...row, attemptCount: 2 }), attempts[0]);
  assert.notEqual(verifiedAttemptKey({ ...row, profile: { ...profile, openId: "new" } }), attempts[0]);
  assert.equal(row.lastSuccessAt, null);
  assert.equal(row.status, "DEFERRED");
  // A manual write completed while waiting. No second provider submission.
  profile.lzyumiLastLookupAt = new Date(Date.now() - 1000);
  await processLzyumiRefreshQueue(2);
  assert.equal(attempts.length, 2);
  assert.equal(row.status, "SUCCEEDED");
  assert.deepEqual(row.lastSuccessAt, profile.lzyumiLastLookupAt);
});
