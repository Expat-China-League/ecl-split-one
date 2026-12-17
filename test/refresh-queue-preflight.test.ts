import assert from "node:assert/strict";
import test from "node:test";
import { localQueueTarget, summarizeRefreshQueue } from "../scripts/refresh-queue-inventory";

const group = (status: string, count = 1) => ({ status, _count: { _all: count } });

test("a rollback inventory counts all outstanding work without a due-time or eligibility filter", () => {
  const report = summarizeRefreshQueue([
    group("SUCCEEDED", 8), group("WAITING"), group("DEFERRED"), group("VERIFYING"),
  ]);
  assert.equal(report.state, "blocked");
  assert.equal(report.unfinished, 3);
  assert.deepEqual(report.counts, {
    PENDING: 0, PROCESSING: 0, FAILED: 0, WAITING: 1, VERIFYING: 1, DEFERRED: 1,
    SUCCEEDED: 8, unknown: 0,
  });
  for (const status of ["PENDING", "PROCESSING", "FAILED", "WAITING", "DEFERRED", "VERIFYING"]) {
    assert.equal(summarizeRefreshQueue([group(status)]).state, "blocked");
  }
  assert.equal(summarizeRefreshQueue([]).state, "drained");
  assert.equal(summarizeRefreshQueue([group("SUCCEEDED", 15)]).state, "drained");
});

test("unknown statuses block rollback without echoing arbitrary values", () => {
  const report = summarizeRefreshQueue([
    group("succeeded"), group("constructor"), group("__proto__"), group("Example#TEST", 2),
  ]);
  assert.equal(report.state, "blocked");
  assert.equal(report.counts.unknown, 5);
  assert.equal(report.unfinished, 5);
  assert.doesNotMatch(JSON.stringify(report), /succeeded|constructor|__proto__|Example/);
  for (const value of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => summarizeRefreshQueue([group("SUCCEEDED", value)]));
  }
});

test("queue preflight requires an explicit loopback test database and rejects redirection", () => {
  const local = "postgresql://127.0.0.1:5432/ecl_test";
  assert.equal(localQueueTarget("test", local)?.database, "ecl_test");
  assert.ok(localQueueTarget("test", "postgres://[::1]:5543/ecl_queue_fixture?sslmode=disable"));
  for (const mode of [undefined, "development", "production"]) {
    assert.equal(localQueueTarget(mode, local), null);
  }
  for (const url of [
    undefined, "invalid", "https://127.0.0.1:5432/ecl_test", "postgres://127.0.0.1/ecl_test",
    "postgres://db.example.invalid:5432/ecl_test", "postgres://127.0.0.1:5432/ecl",
    local + "?host=db.example.invalid", local + "?schema=other", local + "#other",
  ]) {
    assert.equal(localQueueTarget("test", url), null);
  }
});
