import { strict as assert } from "node:assert";
import { test } from "node:test";
import { reportMetrics, reportTeamGold } from "../lib/inhouse-report-metrics";

test("team totals must fit the database before starting the transaction", () => {
  const one = { echartsMap: { goldEarned: 1 } };
  const limit = { echartsMap: { goldEarned: "2147483647" } };
  assert.equal(reportTeamGold([limit]), 2147483647);
  assert.equal(reportTeamGold([limit, one]), null);
  assert.equal(reportTeamGold([one, { goldEarned: 11000 }]), 11001);
});

test("report rows and team totals use full precision even when display gold looks integral", () => {
  const seats = [
    { goldEarned: 12, totalDamageDealt: 8.2, echartsMap: { goldEarned: 12034, totalDamageDealt: "8231" } },
    { goldEarned: 9.1, totalDamageDealt: 3, echartsMap: { goldEarned: "9123", totalDamageDealt: 0 } },
  ].map(reportMetrics);
  assert.deepEqual(seats, [{ gold: 12034, damage: 8231 }, { gold: 9123, damage: 0 }]);
  assert.equal(seats.reduce((sum, seat) => sum + seat.gold, 0), 21157);
});

test("prepared full unit values are not scaled and invalid chart values cannot overwrite them", () => {
  const values = { goldEarned: 10555, totalDamageDealt: 4855 };
  for (const invalid of [null, undefined, false, "", -1, 1.1, "10k", Infinity, 2 ** 31]) {
    assert.deepEqual(reportMetrics({ ...values, echartsMap: { goldEarned: invalid, totalDamageDealt: invalid } }),
      { gold: 10555, damage: 4855 });
  }
  assert.deepEqual(reportMetrics(values), { gold: 10555, damage: 4855 });
  assert.deepEqual(reportMetrics({}), { gold: 0, damage: 0 });
});
