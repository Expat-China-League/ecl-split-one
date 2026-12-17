"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { createHmac, randomUUID, randomBytes } = require("node:crypto");
const { once } = require("node:events");
const { spawn } = require("node:child_process");
const path = require("node:path");

const cli = path.resolve(__dirname, "..", "inspect-cached-facts.cjs");
const token = "synthetic-access-".repeat(3);
const subjects = [{ server: "ionia", riotId: "Sample#ONE" }, { server: "super", riotId: "Example#TWO" }];
const pins = { source: "example", transport: "direct" };

async function invoke(input, env = "test") {
  const proc = spawn(process.execPath, [cli], {
    env: { NODE_ENV: env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, timeout: 12000,
  });
  let stdout = "", stderr = "";
  proc.stdout.on("data", data => { stdout += data; });
  proc.stderr.on("data", data => { stderr += data; });
  const exit = once(proc, "close");
  proc.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  const [code] = await exit;
  assert.equal(stderr, "");
  assert.doesNotMatch(stdout, /#ONE|#TWO|synthetic-access|authorization|127\.0\.0\.1|[0-9a-f]{8}-[0-9a-f]{4}|private-marker/i);
  if (typeof input?.proofKey === "string" && input.proofKey) assert.ok(!stdout.includes(input.proofKey));
  const result = JSON.parse(stdout);
  assert.equal(result.officialRefreshEligible, false);
  assert.equal(code, result.ok ? 0 : 1);
  return result;
}

async function local(t, mutate = () => {}) {
  const ids = subjects.map(() => randomUUID());
  const calls = [];
  const captured = new Date(Date.now() - 1000).toISOString();
  const old = new Date(Date.now() - 600000).toISOString();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const correlationId = randomUUID();
    res.setHeader("x-correlation-id", correlationId);
    res.setHeader("content-type", "application/json");
    let result;
    if (req.method === "POST" && url.pathname === "/v1/lookups") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const intent = JSON.parse(body);
      calls.push({ method: req.method, path: req.url, headers: req.headers, intent });
      const n = subjects.findIndex(s => s.server === intent.server && s.riotId === intent.riotId);
      const href = "/v1/players/" + ids[n];
      const suffix = intent.queue === "all" ? "" : "?queue=" + intent.queue;
      result = {
        id: randomUUID(), correlationId, state: "complete", retryAfterMs: 0, sections: [
          { section: "profile", outcome: "ready", href, version: 1 },
          { section: "history", outcome: "ready", href: href + "/history" + suffix, version: 2 },
        ],
      };
    } else {
      calls.push({ method: req.method, path: req.url, headers: req.headers });
      const n = ids.findIndex(id => url.pathname.startsWith("/v1/players/" + id));
      if (n < 0) { res.writeHead(404).end(); return; }
      const { server: area, riotId } = subjects[n];
      const queue = url.searchParams.get("queue") || "all";
      const profile = url.pathname === "/v1/players/" + ids[n];
      const rank = { queue: "solo", tier: "Diamond", lp: 0, wins: 2, losses: 1 };
      const ranks = n ? [rank, { ...rank, queue: "flex" }] : [{ ...rank, wins: null }];
      const size = queue === "all" ? 217 : queue === "solo" ? 3 : 0;
      const games = Array.from({ length: size }, (_, i) => ({
        id: "game-" + i, queue: i < 3 ? "solo" : "all", champion: "Test", won: i < 3 ? false : null,
        role: null, playedAt: null, kills: 0, assists: null, items: [0, null, 2],
      }));
      const stale = profile ? !n : queue === "solo";
      result = { ...pins, correlationId, version: 3, id: ids[n], schemaVersion: "1", visibility: "ecl",
        section: profile ? "profile" : "history", completeness: "complete", availability: "available",
        // Age still wins over a stale cache's old freshness marker.
        observedAt: stale ? old : captured, freshness: "fresh",
        coverage: { queue, observed: profile ? 1 : size, total: profile ? 1 : size },
        data: { verified: true, server: area, private: "private-marker",
          ...(profile ? { riotId, ranks } : { playerId: ids[n], games }) },
      };
    }
    mutate(result, res);
    res.end(JSON.stringify(result));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { calls, config: { ...pins, token, subjects, url: "http://127.0.0.1:" + server.address().port } };
}

test("loopback reader counts each window in full and recognizes stale, overlapping and explicitly empty lists", async t => {
  const { calls, config } = await local(t);
  const result = await invoke(config);
  assert.equal(result.ok, true);
  assert.equal(result.subjects, 2);
  assert.equal(Object.hasOwn(result, "proof"), false);
  assert.equal(result.staleProfiles, 1);
  assert.equal(result.distinctGames, 434);
  assert.equal(result.windows.all.games, 434);
  assert.equal(result.windows.solo.games, 6);
  assert.equal(result.windows.solo.stale, 2);
  assert.equal(result.windows.flex.empty, 2);
  assert.equal(result.windows.flex.stale, 0);
  assert.deepEqual(result.missingRanks, { solo: 0, flex: 1 });
  assert.equal(result.reasons["no-official-binding"], 2);
  assert.equal(result.reasons["incomplete-solo-rank"], 1);
  assert.equal(result.byServer.super.missingRanks.flex, 0);
  assert.equal(result.byServer.ionia.missingRanks.flex, 1);
  assert.equal(result.reasons["missing-solo-history"], undefined);
  assert.equal(result.reasons["missing-flex-history"], undefined);
  assert.equal(calls.length, 18);
  assert.ok(calls.every(c => c.headers.authorization === "Bearer " + token));
  const posts = calls.filter(c => c.method === "POST");
  const keys = posts.map(p => p.headers["idempotency-key"]);
  assert.equal(new Set(keys).size, 6);
  assert.ok(keys.every(key => /^[a-f0-9]{8}-(?:[0-9a-f]{4}-){3}[a-f0-9]{12}$/.test(key)));
  assert.deepEqual(posts.map(p => p.intent), subjects.flatMap(s => ["all", "solo", "flex"].map(queue => ({
    region: "CN", ...s, sections: ["profile", "history"], queue, freshness: "cached",
  }))));
});

test("one optional receipt covers decoded sections in input and window order without sending the key", async t => {
  const proofKey = randomBytes(32).toString("hex");
  const pairs = [];
  const { calls, config } = await local(t, value => {
    if (value.sections) pairs.push({});
    else {
      if (value.section === "history" && value.data.games.length) {
        value.data.games[0].playedLocalTime = "02-29 23:59";
      }
      pairs.at(-1)[value.section] = value;
    }
  });
  const result = await invoke({ ...config, subjects: subjects.toReversed(), proofKey });
  assert.equal(result.ok, true);
  assert.equal(pairs.length, 6);
  assert.deepEqual(pairs.map(pair => pair.history.coverage.queue), ["all", "solo", "flex", "all", "solo", "flex"]);
  assert.equal(pairs[0].profile.data.server, "super");
  const lines = pairs.map(({ profile: p, history: h }) =>
    JSON.stringify([p.id, p.version, p.observedAt, p.data, h.version, h.observedAt, h.coverage, h.data]));
  const expected = createHmac("sha256", Buffer.from(proofKey, "hex")).update(lines.join("\n") + "\n");
  assert.equal(result.proof, expected.digest("hex"));
  assert.ok(!JSON.stringify(calls).includes(proofKey));
  assert.equal(Object.hasOwn(result.byServer.super, "proof"), false);
});

test("invalid proof keys fail before dispatch and invalid local dates suppress the entire receipt", async t => {
  const { calls, config } = await local(t, fact => {
    if (fact.section === "history" && fact.coverage.queue === "solo" && fact.data.server === "super") {
      fact.data.games.at(-1).playedLocalTime = "02-30 00:00";
    }
  });
  for (const proofKey of [null, 1, "", "a".repeat(63), "b".repeat(65), "A".repeat(64), "g".repeat(64)]) {
    assert.equal((await invoke({ ...config, proofKey })).reason, "configuration");
  }
  const shared = "a".repeat(64);
  assert.equal((await invoke({ ...config, token: shared, proofKey: shared })).reason, "configuration");
  assert.equal(calls.length, 0);
  const result = await invoke({ ...config, proofKey: randomBytes(32).toString("hex") });
  assert.deepEqual(result, { ok: false, officialRefreshEligible: false, reason: "invalid_card" });
});

test("a partial zero-card window stays distinct from an empty one, and explicit staleness is preserved", async t => {
  const { config } = await local(t, fact => {
    if (fact.section === "history" && fact.coverage.queue === "flex") {
      fact.completeness = "partial";
      fact.coverage.total = 1;
      fact.freshness = "stale";
    }
  });
  const result = await invoke(config);
  assert.equal(result.ok, true);
  assert.deepEqual(result.windows.flex, { verified: 2, games: 0, empty: 0, stale: 2, partial: 2 });
  assert.equal(result.reasons["partial-history"], 2);
});

test("invalid input, production use and non-loopback URLs never dispatch", async t => {
  const { calls, config } = await local(t);
  for (const value of ["{", { ...config, token: "short" }, { ...config, subjects: [] },
    { ...config, url: "http://example.invalid:8000" }, { ...config, url: config.url + "/path" },
    { ...config, url: config.url + "/hidden/.." }, { ...config, url: config.url.replace("127.0.0.1", "127.1") },
    { ...config, subjects: [subjects[0], subjects[0]] }]) {
    assert.equal((await invoke(value)).ok, false);
  }
  assert.equal((await invoke(config, "production")).ok, false);
  assert.equal(calls.length, 0);
});

test("receipts outside the admitted read paths, redirects and pending responses fail without a follow-up", async t => {
  for (const mutate of [
    value => { value.sections[1].href = "http://example.invalid/forbidden"; },
    value => { value.state = "pending"; },
    value => { value.sections[1].outcome = "withdrawn"; },
    value => { value.correlationId = "other"; },
    (_, res) => { res.statusCode = 302; res.setHeader("location", "/unexpected"); },
    (_, res) => { res.statusCode = 202; },
    (_, res) => { res.statusCode = 403; },
  ]) {
    const { calls, config } = await local(t, mutate);
    assert.equal((await invoke(config)).ok, false);
    assert.equal(calls.length, 1);
  }
});

test("missing permission, cross-window conflicts, wrong binding and malformed revisions fail closed", async t => {
  for (const mutate of [
    fact => { fact.visibility = "foreign"; },
    fact => { fact.id = randomUUID(); },
    fact => { fact.source = "other"; },
    fact => { fact.version = 1; },
    fact => { fact.data.playerId = randomUUID(); },
    fact => { fact.data.server = "super"; },
    fact => { fact.data.games[1].queue = "flex"; },
    fact => { fact.data.games[1].won = true; },
    fact => { fact.coverage.total = 0; },
    fact => { fact.observedAt = new Date(Date.now() + 60000).toISOString(); },
    fact => { fact.correlationId = "private-marker"; },
  ]) {
    const { config } = await local(t, fact => { if (fact.section === "history" && fact.coverage.queue === "solo") mutate(fact); });
    assert.equal((await invoke(config)).ok, false);
  }
});
