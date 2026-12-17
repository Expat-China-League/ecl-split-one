import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";
import { DeferredVerifiedRead, type VerifiedReadOptions } from "../lib/verified-refresh-budget";

function queued(id: string, status = "PENDING", due = Date.now()) {
  return {
    id, status, nextAttemptAt: new Date(due), updatedAt: new Date(),
    lastAttemptAt: null as Date | null, lastSuccessAt: null as Date | null,
    attemptCount: 0, notifiedAt: null as Date | null, lastError: null as string | null,
    profile: {
      id, displayName: id, riotName: id, riotTag: "TEST", openId: "fixture-" + id, chinaServerId: 1,
      accountStatus: "ACTIVE", verificationStatus: "VERIFIED", lzyumiLastLookupAt: null as Date | null,
    },
  };
}

type Row = ReturnType<typeof queued>;
type Selection = {
  where: { status: { in: string[] }; nextAttemptAt: { lte: Date } };
  orderBy: Partial<Record<"nextAttemptAt" | "updatedAt" | "id", "asc" | "desc">>[];
  take: number;
};
type Guard = {
  id?: string; status: string; updatedAt?: Date; lastAttemptAt?: Date;
  nextAttemptAt?: { gt: Date }; profile?: { is: Partial<Row["profile"]> };
};

test("verified batch selection and failure accounting", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T00:00:00Z") });
  const source = process.env.ECL_FACTS_SCHEDULED_SOURCE;
  const compatibility = process.env.ECL_FACTS_COMPATIBILITY;
  process.env.ECL_FACTS_SCHEDULED_SOURCE = "verified";
  t.after(() => {
    if (source === undefined) delete process.env.ECL_FACTS_SCHEDULED_SOURCE;
    else process.env.ECL_FACTS_SCHEDULED_SOURCE = source;
    if (compatibility === undefined) delete process.env.ECL_FACTS_COMPATIBILITY;
    else process.env.ECL_FACTS_COMPATIBILITY = compatibility;
  });

  let rows: Row[] = [];
  let onRead: (id: string) => void = () => {};
  const calls: { id: string; key?: string }[] = [];
  let notifications = 0;
  const database = {
    lzyumiRefreshQueue: {
      async findMany({ where, orderBy, take }: Selection) {
        const due = rows.filter(r => where.status.in.includes(r.status) && r.nextAttemptAt <= where.nextAttemptAt.lte);
        for (const order of [...orderBy].reverse()) {
          const k = Object.keys(order)[0] as keyof typeof order;
          const sign = order[k] === "asc" ? 1 : -1;
          due.sort((a, b) => a[k] < b[k] ? -sign : a[k] > b[k] ? sign : 0);
        }
        // A concurrent write must not mutate the snapshot already selected.
        return structuredClone(due.slice(0, take));
      },
      async updateMany({ where, data }: { where: Guard; data: Partial<Row> }) {
        if (!where.id) return { count: 0 }; // No abandoned legacy PROCESSING rows.
        const row = rows.find(r => r.id === where.id);
        if (!row || row.status !== where.status ||
          (where.updatedAt && +where.updatedAt !== +row.updatedAt) ||
          (where.lastAttemptAt && where.lastAttemptAt.getTime() !== row.lastAttemptAt?.getTime()) ||
          (where.nextAttemptAt?.gt && row.nextAttemptAt <= where.nextAttemptAt.gt)) return { count: 0 };
        for (const [k, expected] of Object.entries(where.profile?.is ?? {})) {
          const actual = row.profile[k as keyof Row["profile"]];
          if (expected instanceof Date ? !(actual instanceof Date && +expected === +actual) : expected !== actual) {
            return { count: 0 };
          }
        }
        Object.assign(row, data, { updatedAt: new Date() });
        return { count: 1 };
      },
    },
  };
  const modules = Module as typeof Module & { _load: (id: string, ...args: unknown[]) => unknown };
  const load = modules._load;
  t.mock.method(modules, "_load", function (this: typeof Module, id: string, ...args: unknown[]) {
    if (id === "@/lib/prisma") return { prisma: database };
    if (id === "@/lib/kook-notifier") return {
      hasKookAdminNotifier: () => true,
      notifyKookAdmins: async () => { notifications++; },
    };
    if (id === "@/lib/account-stats-refresh") return {
      LZYUMI_REFRESH_INTERVAL_MS: 12 * 3600_000,
      async refreshAccountProfileStats(profile: Row["profile"], options: VerifiedReadOptions) {
        calls.push({ id: profile.id, key: options.attempt?.key });
        onRead(profile.id);
        return { ok: true, skipped: false, profileId: profile.id };
      },
    };
    return load.call(this, id, ...args);
  });
  const { processLzyumiRefreshQueue: run } = createRequire(import.meta.url)(
    "../lib/lzyumi-refresh-queue.ts",
  ) as typeof import("../lib/lzyumi-refresh-queue");
  t.beforeEach(() => {
    calls.length = 0;
    notifications = 0;
    onRead = () => {};
    process.env.ECL_FACTS_SCHEDULED_SOURCE = "verified";
    delete process.env.ECL_FACTS_COMPATIBILITY;
  });

  await t.test("one timely continuation, then an older waiting player gets a turn at limit one", async () => {
    const a = queued("a");
    const b = queued("b", "PENDING", Date.now() + 91_000);
    rows = [a, b];
    onRead = id => {
      if (id === "a" && calls.length <= 2) {
        t.mock.timers.tick(89_000);
        throw new DeferredVerifiedRead(new Date(Date.now() + 3000));
      }
    };
    await run(1);
    assert.equal(a.status, "WAITING");
    t.mock.timers.tick(1000);
    assert.deepEqual(await run(1), []);
    t.mock.timers.tick(2000);
    await run(1);
    assert.equal(a.status, "DEFERRED");
    assert.equal(a.attemptCount, 0);
    t.mock.timers.tick(3000);
    await run(1);
    assert.equal(b.status, "SUCCEEDED");
    await run(1);
    assert.deepEqual(calls.map(c => c.id), ["a", "a", "b", "a"]);
    assert.ok(calls[0].key);
    assert.equal(calls[1].key, calls[0].key);
    assert.equal(calls[3].key, calls[0].key);
    assert.notEqual(calls[2].key, calls[0].key);
    assert.equal(a.status, "SUCCEEDED");
  });

  await t.test("an abandoned verified claim becomes a priority only after its reclaim time", async () => {
    const a = queued("abandoned", "VERIFYING", Date.now() + 100_000);
    a.lastAttemptAt = new Date();
    rows = [a, queued("ordinary", "PENDING", Date.now() + 99_999)];
    t.mock.timers.tick(99_998);
    assert.deepEqual(await run(1), []);
    t.mock.timers.tick(2);
    await run(1);
    assert.deepEqual(calls.map(c => c.id), [a.id]);
    assert.equal(a.status, "SUCCEEDED");
  });

  await t.test("the legacy selector leaves all verified continuations alone", async () => {
    process.env.ECL_FACTS_SCHEDULED_SOURCE = "legacy";
    rows = ["WAITING", "VERIFYING", "DEFERRED"].map(status => queued(status, status));
    const before = structuredClone(rows);
    assert.deepEqual(await run(3), []);
    assert.deepEqual(rows, before);
    assert.equal(calls.length, 0);
  });

  for (const change of ["manual refresh", "lease expiry", "reclaim"] as const) {
    await t.test("a late failure after " + change + " cannot count or notify", async () => {
      const row = queued(change);
      row.attemptCount = 2;
      rows = [row];
      onRead = () => {
        if (change === "manual refresh") row.profile.lzyumiLastLookupAt = new Date();
        else {
          t.mock.timers.tick(101_000);
          if (change === "reclaim") {
            row.lastAttemptAt = new Date();
            row.nextAttemptAt = new Date(Date.now() + 100_000);
          }
        }
        throw new Error("late failure");
      };
      const results = await run(1);
      assert.equal(calls.length, 1);
      assert.ok(results.every(r => r.ok && "skipped" in r && r.skipped));
      assert.notEqual(row.status, "FAILED");
      assert.ok(row.attemptCount < 3);
      assert.equal(row.notifiedAt, null);
      assert.equal(notifications, 0);
      if (change === "manual refresh") {
        await run(1);
        assert.equal(calls.length, 1);
        assert.equal(row.status, "SUCCEEDED");
        assert.deepEqual(row.lastSuccessAt, row.profile.lzyumiLastLookupAt);
      } else {
        assert.equal(row.status, "VERIFYING");
      }
    });
  }

  await t.test("isolated failures retain the retry record and leave notification available after rollback", async () => {
    const row = queued("isolated");
    row.attemptCount = 2;
    rows = [row];
    onRead = () => { throw new Error("synthetic outage"); };
    process.env.ECL_FACTS_COMPATIBILITY = "isolated";
    const results = await run(1);
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, false);
    assert.equal(row.status, "FAILED");
    assert.equal(row.attemptCount, 3);
    assert.equal(row.lastError, "synthetic outage");
    assert.equal(+row.nextAttemptAt, Date.now() + 6 * 3600_000);
    assert.equal(row.notifiedAt, null);
    assert.equal(notifications, 0);
    delete process.env.ECL_FACTS_COMPATIBILITY;
    assert.deepEqual(await run(1), []);
    t.mock.timers.tick(6 * 3600_000);
    await run(1);
    assert.equal(row.attemptCount, 4);
    assert.ok(row.notifiedAt);
    assert.equal(notifications, 1);
    t.mock.timers.tick(6 * 3600_000);
    await run(1);
    assert.equal(row.attemptCount, 5);
    assert.equal(notifications, 1);
  });

  await t.test("a real third failure notifies once without blocking its batch sibling", async () => {
    const first = queued("first");
    first.attemptCount = 2;
    const second = queued("second");
    rows = [first, second];
    onRead = id => { if (id === first.id) throw new Error("unavailable"); };
    const results = await run(2);
    assert.equal(results.filter(r => !r.ok).length, 1);
    assert.equal(first.status, "FAILED");
    assert.equal(first.attemptCount, 3);
    assert.equal(+first.nextAttemptAt, Date.now() + 6 * 3600_000);
    assert.equal(second.status, "SUCCEEDED");
    assert.equal(notifications, 1);
    assert.deepEqual(await run(2), []);
  });
});
