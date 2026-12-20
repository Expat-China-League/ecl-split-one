import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import Module, { createRequire } from "node:module";
import test from "node:test";

test("Game Finder keeps the deployed broker contract, identity check and retry response", async (t) => {
  // Next replaces this marker with an empty module in the server build.
  const loader = createRequire(import.meta.url);
  const modules = Module as typeof Module & { _load: (id: string, ...args: unknown[]) => unknown };
  const load = modules._load;
  const marker = t.mock.method(modules, "_load", function (this: typeof Module, id: string, ...args: unknown[]) {
    return id === "server-only" ? {} : load.call(this, id, ...args);
  });
  const env = {
    ECL_FEATURE_FLAG_PROVIDER: "environment",
    CHINA_STATS_BROKER_ENABLED: "true",
    CHINA_STATS_BROKER_URL: "https://broker.example.invalid/service",
    CHINA_STATS_BROKER_SECRET: "test-only-broker-key",
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const { handleGameFinderSearch } = loader("../lib/game-finder-route.ts") as typeof import("../lib/game-finder-route.ts");
  marker.mock.restore();

  const requestBody = { riotId: "Test Player#DW", areaId: 1, targetDate: "2026-12-10", dayWindow: 1 };
  const evidence = {
    resolvedRiotId: requestBody.riotId, areaId: 1, historyCount: 1, detailsChecked: 1, failedDetails: 0,
    games: [{ game: { gameId: "test-1" }, detail: { data: { rosterShape: "3v3", rankedInhouseEligible: false } } }],
  };
  const subject = "account:" + createHmac("sha256", env.CHINA_STATS_BROKER_SECRET)
    .update("game-finder:192.0.2.1").digest("hex");
  let upstream = Response.json(evidence);
  const transport = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), env.CHINA_STATS_BROKER_URL + "/game-finder/search");
    assert.equal(init?.method, "POST");
    assert.equal(init.cache, "no-store");
    assert.ok(init.signal);
    assert.deepEqual(JSON.parse(String(init.body)), requestBody);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Authorization"), "Bearer " + env.CHINA_STATS_BROKER_SECRET);
    assert.equal(headers.get("X-ECL-Subject"), subject);
    return upstream;
  });
  function search() {
    return handleGameFinderSearch(new Request("http://localhost/api/admin/game-finder/search", {
      method: "POST", body: JSON.stringify(requestBody), headers: { "x-forwarded-for": "192.0.2.1" },
    }));
  }

  const success = await search();
  assert.equal(success.status, 200);
  assert.match(success.headers.get("Cache-Control") ?? "", /private, no-store/);
  assert.deepEqual(await success.json(), evidence);

  upstream = Response.json({ ...evidence, resolvedRiotId: "Other#DW" });
  assert.equal((await search()).status, 503);
  upstream = Response.json({ code: "rate_limited" }, { status: 429, headers: { "Retry-After": "20" } });
  const throttled = await search();
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers.get("Retry-After"), "20");
  assert.deepEqual(await throttled.json(), { message: "Too many lookups right now. Try again in a moment." });

  const original = process.env.ECL_FACTS_COMPATIBILITY;
  try {
    process.env.ECL_FACTS_COMPATIBILITY = "isolated";
    const held = await search();
    assert.equal(held.status, 503);
    assert.match(held.headers.get("cache-control") ?? "", /private, no-store/);
    assert.deepEqual(await held.json(), { message: "Custom game discovery is unavailable." });
    assert.equal(transport.mock.callCount(), 3);
  } finally {
    if (original === undefined) delete process.env.ECL_FACTS_COMPATIBILITY;
    else process.env.ECL_FACTS_COMPATIBILITY = original;
  }
  process.env.CHINA_STATS_BROKER_ENABLED = "false";
  assert.equal((await search()).status, 503);
  assert.equal(transport.mock.callCount(), 3);
});
