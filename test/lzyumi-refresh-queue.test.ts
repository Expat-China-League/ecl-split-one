import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";

test("scheduled discovery cannot move retries, pending work or active claims ahead of their deadlines", async t => {
  const ids = ["new", "due", "lost-race"];
  const now = new Date("2026-01-16T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const stale = { OR: [
    { lzyumiLastLookupAt: null },
    { lzyumiLastLookupAt: { lt: new Date("2026-01-15T12:00:00Z") } },
  ] };
  const due = { status: "SUCCEEDED", nextAttemptAt: { lte: now } };
  const database = {
    accountProfile: {
      findMany: async ({ where, take }: { where: { AND: unknown }; take: number }) => {
        // Exclude already scheduled rows before the limit, so another player can be discovered.
        assert.equal(take, 3);
        assert.deepEqual(where.AND, [stale, { OR: [
          { lzyumiRefreshQueue: { is: null } },
          { lzyumiRefreshQueue: { is: due } },
        ] }]);
        return ids.map(id => ({ id }));
      },
    },
    lzyumiRefreshQueue: {
      updateMany: async ({ where, data }: { where: unknown; data: unknown }) => {
        // A competing process may have claimed, failed or refreshed a selected row.
        assert.deepEqual(where, { profileId: { in: ids }, ...due, profile: { is: stale } });
        assert.deepEqual(data, { status: "PENDING", nextAttemptAt: now });
        return { count: 1 };
      },
      createMany: async ({ data, skipDuplicates }: { data: unknown; skipDuplicates: boolean }) => {
        assert.equal(skipDuplicates, true);
        assert.deepEqual(data, ids.map(profileId => ({ profileId, status: "PENDING", nextAttemptAt: now })));
        return { count: 1 };
      },
    },
    $transaction: (queries: Promise<unknown>[]) => Promise.all(queries),
  };
  const modules = Module as typeof Module & { _load: (id: string, ...args: unknown[]) => unknown };
  const load = modules._load;
  t.mock.method(modules, "_load", function (this: typeof Module, id: string, ...args: unknown[]) {
    if (id === "@/lib/prisma") return { prisma: database };
    return load.call(this, id, ...args);
  });
  const { enqueueDueLzyumiRefreshes } = createRequire(import.meta.url)("../lib/lzyumi-refresh-queue.ts") as
    typeof import("../lib/lzyumi-refresh-queue");
  assert.equal(await enqueueDueLzyumiRefreshes(3), 2);
});
