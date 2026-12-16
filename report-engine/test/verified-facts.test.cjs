"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { bindingKey, verifiedClient, verifiedWorkerClient, verifiedWriter, workerRole } = require("../verified-facts.cjs");
const { processViewerRefreshJob } = require("../viewer-refresh-worker.cjs");

const target = {
  profileId: "account-one", riotName: "Synthetic", riotTag: "FIX", openId: "local-reference",
  chinaServerId: 1, expectedLastLookupAt: null,
};
const profileRef = "stable-01";
const observed = new Date(Date.now() - 5_000).toISOString();
const job = { id: "test-job", target, leaseToken: "d".repeat(64), leaseExpiresAt: new Date(Date.now() + 120000).toISOString() };
const env = {
  NODE_ENV: "test",
  ECL_FACTS_ORIGIN: "https://facts.invalid", ECL_FACTS_TOKEN: "x".repeat(40),
  ECL_FACTS_BINDINGS: JSON.stringify({ [bindingKey(target)]: profileRef }),
};

function fixture({ change = x => x, lose = false, failure, area = target, override = {} } = {}) {
  const sends = [];
  const server = area.chinaServerId === 1 ? "ionia" : "super";
  const profilePath = "/v1/players/" + profileRef;
  const base = {
    schemaVersion: "1", id: profileRef, version: 1, availability: "available", source: "synthetic", transport: "fixture",
    completeness: "complete", freshness: "fresh", visibility: "ecl", observedAt: observed,
  };
  const queues = ["solo", "flex"];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    sends.push({ url, init });
    assert.equal(parsed.origin, env.ECL_FACTS_ORIGIN);
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.Authorization, "Bearer " + env.ECL_FACTS_TOKEN);
    if (failure) return new Response("", { status: failure });
    let result;
    if (path === "/v1/lookups") {
      const intent = JSON.parse(init.body);
      assert.equal(intent.playerId, profileRef);
      assert.equal(intent.server, server);
      if (lose && intent.queue === "solo") {
        lose = false;
        throw new Error("untrusted upstream text");
      }
      result = { id: intent.queue, state: "pending", sections: [], retryAfterMs: 1 };
    } else if (path.startsWith("/v1/jobs/")) {
      const queue = path.slice(9);
      const history = { section: "history", outcome: "ready", href: profilePath + "/history?queue=" + queue, version: 1 };
      const profile = { section: "profile", outcome: "ready", href: profilePath, version: 1 };
      result = { id: queue, state: "complete", retryAfterMs: 0, sections: queue === "solo" ? [profile, history] : [history] };
    } else if (path === profilePath) {
      result = { ...base, section: "profile", coverage: { queue: "all", observed: 1, total: 1 }, data: {
        server, riotId: "Synthetic#FIX", verified: true, unused: "private",
        ranks: queues.map(queue => ({ queue, tier: "DIAMOND", lp: 0, wins: 5, losses: 2 })),
      } };
    } else if (path === profilePath + "/history") {
      const queue = parsed.searchParams.get("queue");
      const games = Array.from({ length: 25 }, (_, n) => ({ id: queue + "-" + n, queue, won: n % 2 === 0, champion: "Sample" }));
      result = { ...base, section: "history", coverage: { queue, observed: games.length, total: games.length },
        data: { playerId: profileRef, verified: true, server, games } };
    } else assert.fail("unrecognized route");
    return Response.json(change(result, path), { status: init.method === "POST" ? 202 : 200 });
  };
  const config = { ...env, ...override, ECL_FACTS_BINDINGS: JSON.stringify({ [bindingKey(area)]: profileRef }) };
  return { sends, read: verifiedClient(config, fetchImpl) };
}

test("role isolation keeps reports, refresh claims and browser startup independent", () => {
  assert.deepEqual(workerRole({}), { reports: true, refresh: true, verified: false });
  assert.deepEqual(workerRole({ ECL_FACTS_WORKER_ROLE: "verified-refresh" }), { reports: false, refresh: true, verified: true });
  assert.deepEqual(workerRole({ ECL_FACTS_WORKER_ROLE: "reports-only" }), { reports: true, refresh: false, verified: false });
  assert.throws(() => workerRole({ ECL_FACTS_WORKER_ROLE: "typo" }), { code: "configuration" });
  for (const url of ["https://example.invalid/test", "https://u:p@example.invalid", "http://example.invalid"]) {
    assert.throws(() => verifiedClient({ ...env, ECL_FACTS_ORIGIN: url }), { code: "configuration" });
  }
});

test("an HTTPS endpoint cannot introduce fixture facts into production", async () => {
  const production = { NODE_ENV: "production", ECL_FACTS_SOURCE: "approved", ECL_FACTS_TRANSPORT: "direct" };
  for (const override of [
    { NODE_ENV: "production" }, { NODE_ENV: undefined }, { NODE_ENV: "staging" },
    { ...production, ECL_FACTS_SOURCE: "synthetic" }, { ...production, ECL_FACTS_TRANSPORT: "fixture" },
    { ...production, ECL_FACTS_ORIGIN: "https://localhost" },
  ]) {
    assert.throws(() => fixture({ override }), { code: "configuration" });
  }
  await assert.rejects(fixture({ override: production }).read(job), { code: "invalid_evidence" });
  const approved = fixture({ override: production, change(fact) {
    if (fact.section) Object.assign(fact, { source: "approved", transport: "direct" });
    return fact;
  } });
  assert.equal((await approved.read(job)).observedAt, observed);
});

test("rehearsals cannot start a writing worker or inherit a production site by default", () => {
  const assigned = { ...env, ECL_SITE_URL: "https://league.invalid" };
  assert.throws(() => verifiedWriter(assigned), { code: "configuration" });
  assert.throws(() => verifiedWorkerClient(assigned), { code: "configuration" });
  const approved = { ...assigned, ECL_FACTS_SOURCE: "approved", ECL_FACTS_TRANSPORT: "direct" };
  for (const ECL_SITE_URL of [undefined, "", "https://user@example.invalid", "http://example.invalid", "https://example.invalid/proxy"]) {
    assert.throws(() => verifiedWorkerClient({ ...approved, ECL_SITE_URL }), { code: "configuration" });
  }
  assert.equal(typeof verifiedWorkerClient(approved), "function");
});

test("each section must have matching provenance and pass the local age bound", async () => {
  for (const section of ["profile", "solo", "flex"]) {
    for (const [patch, code] of [
      [{ source: "foreign" }, "invalid_evidence"], [{ transport: undefined }, "invalid_evidence"],
      [{ observedAt: new Date(Date.now() - 300000).toISOString() }, "stale"],
      [{ observedAt: new Date(Date.now() + 300000).toISOString() }, "stale"],
    ]) {
      const { read } = fixture({ change(fact) {
        if (fact.section === section || fact.coverage?.queue === section) Object.assign(fact, patch);
        return fact;
      } });
      await assert.rejects(read(job), { code });
    }
  }
});

test("refresh binds both ranked sections on each server, keeps observation age and replays finalization", async () => {
  for (const areaId of [1, 31]) {
    const claim = { ...job, target: { ...target, chinaServerId: areaId } };
    const { sends, read } = fixture({ area: claim.target, lose: true });
    const writes = [];
    const result = await processViewerRefreshJob({
      job: claim,
      lookupProvider: () => read(claim),
      finalize: async body => {
        writes.push(body);
        if (writes.length === 1) throw new Error("lost acknowledgement");
        return "accepted";
      },
    });
    assert.equal(result, "accepted");
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[0], writes[1]);
    const { snapshot, expectedTarget } = writes[0].outcome;
    assert.deepEqual(expectedTarget, claim.target);
    assert.equal(snapshot.observedAt, observed);
    assert.equal(snapshot.profileResponse.battleInfo.openId, target.openId);
    assert.equal(snapshot.profileResponse.battleInfo.areaId, areaId);
    assert.equal(snapshot.profileResponse.battleInfo.mapOneInfoList[0].winPoint, 0);
    assert.equal(snapshot.soloResponse.data.length, 20);
    assert.equal(snapshot.flexResponse.data.length, 20);
    assert.equal(snapshot.flexResponse.data[0].gameId, "flex-0");
    assert.equal(snapshot.recentStat.status, "unavailable");
    assert.doesNotMatch(JSON.stringify(snapshot), /private|stable-01/);
    const posts = sends.filter(s => s.init.method === "POST");
    assert.equal(posts.length, 3);
    assert.equal(new Set(posts.map(s => s.init.headers["Idempotency-Key"])).size, 2);
    assert.doesNotMatch(JSON.stringify(sends), /account-one|local-reference|test-job|Synthetic/);
  }
});

test("missing grants, lease expiry and changed identities fail without requesting a new binding", async () => {
  const { sends, read } = fixture();
  await assert.rejects(read({ ...job, leaseExpiresAt: observed }), { code: "deadline" });
  for (const change of [{ profileId: "other" }, { openId: "different" }, { chinaServerId: 31 }]) {
    await assert.rejects(read({ ...job, target: { ...target, ...change } }), { code: "identity_mismatch" });
  }
  assert.equal(sends.length, 0);
  await assert.rejects(read({ ...job, target: { ...target, expectedLastLookupAt: observed } }), { code: "stale" });
});

test("partial, ambiguous, foreign, stale or malformed evidence never reaches snapshot replacement", async () => {
  for (const mutate of [
    fact => { fact.data.riotId = "Synthetic#OTHER"; },
    fact => { fact.data.server = "super"; },
    fact => { fact.data.verified = false; },
    fact => { fact.visibility = "other"; },
    fact => { fact.version--; },
    fact => { fact.freshness = "stale"; },
    fact => { fact.completeness = "partial"; },
    fact => { fact.data.ranks = []; },
  ]) {
    const { read } = fixture({ change(fact) { if (fact.section === "profile") mutate(fact); return fact; } });
    await assert.rejects(read(job));
  }
  for (const mutate of [
    h => { h.data.games[0].queue = "other"; },
    h => { h.data.games[24].id = h.data.games[0].id; },
    h => { h.data.games = null; },
    h => { h.coverage.observed = 0; },
    h => { h.data.playerId = "unbound"; },
  ]) {
    const { read } = fixture({ change(fact) { if (fact.section === "history") mutate(fact); return fact; } });
    await assert.rejects(read(job));
  }
  const { read, sends } = fixture({ change(value) {
    if (value.state === "complete") value.sections[0].href = "https://other.invalid/untrusted";
    return value;
  } });
  await assert.rejects(read(job), { code: "invalid_evidence" });
  assert.ok(sends.every(s => s.url.startsWith(env.ECL_FACTS_ORIGIN)));
});

test("a newer authorized revision is accepted when a link advances after job completion", async () => {
  const { read } = fixture({ change(value) {
    if (value.section) value.version++;
    return value;
  } });
  assert.equal((await read(job)).observedAt, observed);
});

test("busy, withdrawal, authorization and transport failures never fall through to another reader", async () => {
  for (const [failure, code] of [[429, "busy"], [403, "denied"], [410, "withdrawn"], [503, "busy"], [422, "unsupported"]]) {
    const { read, sends } = fixture({ failure });
    await assert.rejects(read(job), { code });
    assert.equal(sends.length, 2);
  }
  const read = verifiedClient(env, async () => { throw new Error("sensitive failure"); });
  await assert.rejects(read(job), { code: "unavailable", message: "Verified player evidence is unavailable." });
});
