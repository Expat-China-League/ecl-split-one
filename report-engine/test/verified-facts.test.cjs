"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { bindingKey, inspectGeneralProjection, inspectWindowProjection, verifiedClient, verifiedWorkerClient, verifiedWriter, workerRole } = require("../verified-facts.cjs");
const { processViewerRefreshJob, projectViewerRefreshSnapshot } = require("../viewer-refresh-worker.cjs");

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

test("deferred lookups keep both keys, honor the later poll time and recover without a new intent", async t => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  let deferred = true;
  const { sends, read } = fixture({ change(value, path) {
    if (deferred && path === "/v1/lookups") {
      value.retryAfterMs = value.id === "solo" ? 150_000 : 210_000;
    }
    return value;
  } });
  const scheduled = { ...job, paired: true };
  await assert.rejects(read(scheduled), { code: "deadline", retryAt: now + 210_000 });
  assert.equal(sends.length, 2);
  deferred = false;
  await read({ ...scheduled, leaseExpiresAt: new Date(now + 300_000).toISOString() });
  const posts = sends.filter(s => s.init.method === "POST").map(s => s.init.headers["Idempotency-Key"]);
  assert.equal(posts.length, 4);
  assert.equal(new Set(posts).size, 2);
  assert.deepEqual(posts.slice(0, 2), posts.slice(2));
  assert.match(posts[0], /^pair1\.[0-9a-f]{64}\.solo$/);
  assert.equal(posts[1], posts[0].replace(/solo$/, "flex"));
  await read({ ...scheduled, id: "separate" });
  assert.notEqual(sends.filter(s => s.init.method === "POST")[4].init.headers["Idempotency-Key"], posts[0]);
});

test("a scheduled pair rejects later section revisions even while fresh", async () => {
  for (const queue of ["all", "solo", "flex"]) {
    const { read } = fixture({ change(value) {
      if (value.section && value.coverage.queue === queue) value.version++;
      return value;
    } });
    await assert.rejects(read({ ...job, paired: true }), { code: "invalid_evidence" });
    await read(job);
  }
});

test("a selective history cannot replace a default window, including an empty Flex result", async () => {
  for (const level of [fact => fact, fact => fact.coverage, fact => fact.data]) {
    for (const selection of [
      { filter: "champion" }, { filter: "MVP" }, { filter: null }, { selector: "targeted" },
      { selector: "default" }, { selector: null }, { champion: "Sample" }, { champion: 0 },
    ]) {
      const input = generalInput();
      Object.assign(level(input.history), selection);
      const result = inspectGeneralProjection(input);
      assert.equal(result.status, "incompatible");
      assert.equal(result.reason, "invalid_coverage");

      for (const queue of ["solo", "flex"]) {
        const { read } = fixture({ change(fact) {
          if (queue === "flex") soloOnly(fact);
          if (fact.section === "history" && fact.coverage.queue === queue) Object.assign(level(fact), selection);
          return fact;
        } });
        await assert.rejects(read({ ...job, paired: queue === "solo" }), { code: "invalid_coverage" });
      }
    }
  }
});

test("default history accepts card champions and leaves profile metadata alone", async () => {
  const defaults = { filter: "default", champion: null, extra: "metadata" };
  function annotate(fact) {
    if (fact.section === "history" || fact.section === "profile") {
      for (const level of [fact, fact.coverage, fact.data]) {
        Object.assign(level, fact.section === "history" ? defaults : { filter: "other", selector: "profile", champion: "Sample" });
      }
    }
    return fact;
  }
  const { read } = fixture({ change: annotate });
  const { queues } = await read(job);
  for (const queue of [queues.SOLO_DUO, queues.FLEX]) assert.equal(queue.value.data[0].championId, "Sample");

  const input = generalInput();
  annotate(input.profile);
  annotate(input.history);
  for (const queue of ["solo", "flex"]) {
    input.history.coverage.queue = queue;
    for (const game of input.history.data.games) game.queue = queue;
    assert.equal(inspectWindowProjection(input, queue).status, "compatible");
    input.history.data.selector = { champion: "Sample" };
    assert.equal(inspectWindowProjection(input, queue).reason, "invalid_coverage");
    delete input.history.data.selector;
  }
});

test("a targeted Solo receipt fails even when Flex polling is deferred", async () => {
  const { read } = fixture({ change(fact) {
    if (fact.state === "pending" && fact.id === "flex") fact.retryAfterMs = 300_000;
    if (fact.section === "history") fact.coverage.selector = "targeted";
    return fact;
  } });
  await assert.rejects(read({ ...job, paired: true }), { code: "invalid_coverage" });
});

test("a pending sibling cannot mask withdrawal and cancellation stops status polling", async () => {
  const refused = fixture({ change(value, path) {
    if (path === "/v1/lookups") {
      value.retryAfterMs = 200_000;
      if (value.id === "flex") value.state = "withdrawn";
    }
    return value;
  } });
  await assert.rejects(refused.read(job), { code: "withdrawn" });
  const controller = new AbortController();
  const cancelled = fixture({ change(value, path) {
    if (path === "/v1/lookups") {
      value.retryAfterMs = 10_000;
      if (value.id === "flex") controller.abort();
    }
    return value;
  } });
  await assert.rejects(cancelled.read({ ...job, signal: controller.signal }), { code: "deadline" });
  assert.equal(cancelled.sends.length, 2);
});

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

function soloOnly(fact) {
  if (fact.section === "profile") fact.data.ranks.pop();
  if (fact.coverage?.queue === "flex") {
    fact.data.games = [];
    fact.coverage.observed = fact.coverage.total = 0;
  }
  return fact;
}

test("an explicitly empty verified Flex window allows a Solo-only viewer snapshot on either server", async () => {
  for (const chinaServerId of [1, 31]) {
    const claim = { ...job, target: { ...target, chinaServerId } };
    const { read } = fixture({ area: claim.target, change: soloOnly });
    const result = await processViewerRefreshJob({
      job: claim, lookupProvider: () => read(claim), finalize: async body => body.outcome,
    });
    assert.equal(result.status, "SUCCEEDED");
    const { profileResponse, soloResponse, flexResponse, observedAt } = result.snapshot;
    assert.deepEqual(profileResponse.battleInfo.mapOneInfoList.map(row => row.type), ["Solo/Duo"]);
    assert.equal(soloResponse.data.length, 20);
    assert.deepEqual(flexResponse.data, []);
    assert.equal(observedAt, observed);
  }
});

test("an absent Flex rank never relaxes evidence, coverage or identity checks", async () => {
  for (const [section, mutate, code = "invalid_evidence"] of [
    ["all", f => { f.data.ranks = []; }],
    ["all", f => { f.data.ranks = null; }],
    ["all", f => { f.data.ranks[0].tier = "-"; }],
    ["all", f => { f.data.ranks[0].queue = "flex"; }],
    ["all", f => { f.data.ranks.push(f.data.ranks[0]); }],
    ["all", f => { f.coverage.observed = 0; }],
    ["all", f => { f.data.leagueEligible = false; }],
    ["all", f => { f.data.scoutingTag = "restricted"; }],
    ["flex", f => { f.coverage.total = 1; }],
    ["flex", f => { f.coverage.observed = 1; }],
    ["flex", f => { f.data.games = null; }],
    ["flex", f => { f.completeness = "partial"; }],
    ["flex", f => { f.freshness = "stale"; }],
    ["flex", f => { f.data.playerId = "another"; }, "identity_mismatch"],
    ["flex", f => { f.data.server = "super"; }, "identity_mismatch"],
  ]) {
    const { read } = fixture({ change(fact) {
      soloOnly(fact);
      if (fact.coverage?.queue === section) mutate(fact);
      return fact;
    } });
    await assert.rejects(read(job), { code });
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

function generalInput() {
  const target = { server: "ionia", playerId: "fixture-bound", riotId: "Synthetic#FIX" };
  const source = "approved-source";
  const transport = "direct";
  const nowMs = Date.parse("2026-12-17T05:17:22Z");
  const base = {
    source, transport, schemaVersion: "1", availability: "available", completeness: "complete",
    visibility: "ecl", freshness: "stale", version: 1, id: target.playerId, correlationId: "fixture",
  };
  const games = Array.from({ length: 217 }, (_, i) => ({
    id: "game-" + i, queue: i % 2 ? "solo" : "all", champion: "Sample", role: null, playedAt: null,
    kills: i % 2 ? 0 : null, deaths: 2, assists: null, durationSeconds: null, won: i % 2 ? false : null,
    items: [0, null, 301], privateExtra: "never return this",
  }));
  return { target, source, transport, nowMs,
    profile: { ...base, section: "profile", observedAt: new Date(nowMs - 480000).toISOString(),
      coverage: { queue: "all", observed: 1, total: 1 },
      data: { server: target.server, riotId: target.riotId, verified: true, level: 0, iconId: 5,
        ranks: [{ queue: "solo", tier: "DIAMOND", lp: null, wins: 0, losses: null }] } },
    history: { ...base, section: "history", observedAt: new Date(nowMs - 360000).toISOString(),
      coverage: { queue: "all", observed: games.length, total: games.length },
      data: { playerId: target.playerId, server: target.server, verified: true, games } },
  };
}

test("offline inspector validates every general card without manufacturing ranked windows or a writable snapshot", () => {
  const input = generalInput();
  const before = structuredClone(input);
  const result = inspectGeneralProjection(input);
  assert.deepEqual(input, before);
  assert.equal(result.status, "compatible");
  assert.equal(result.officialRefreshEligible, false);
  assert.equal(result.games, 217);
  assert.deepEqual(result.rankQueues, ["solo"]);
  assert.equal(result.stale, true);
  assert.equal(result.observedAt, input.profile.observedAt);
  assert.equal(result.historyObservedAt, input.history.observedAt);
  assert.deepEqual(result.reasons, ["missing-solo-history", "missing-flex-history", "incomplete-solo-rank", "missing-flex-rank", "stale"]);
  assert.doesNotMatch(JSON.stringify(result), /fixture-bound|Synthetic|game-|privateExtra|never return|openId/);
  assert.throws(() => projectViewerRefreshSnapshot(job, result), { terminalCode: "IDENTITY_MISMATCH" });

  input.target.server = input.profile.data.server = input.history.data.server = "super";
  input.profile.data.ranks[0] = { queue: "solo", tier: "DIAMOND", lp: 0, wins: 0, losses: 0 };
  input.profile.data.ranks.push({ queue: "flex", tier: "GOLD", lp: 40, wins: 1, losses: 1 });
  for (const fact of [input.profile, input.history]) {
    fact.observedAt = new Date(input.nowMs - 10).toISOString();
    fact.freshness = "fresh";
  }
  const fresh = inspectGeneralProjection(input);
  assert.equal(fresh.status, "compatible");
  assert.equal(fresh.stale, false);
  assert.equal(fresh.officialRefreshEligible, false);
  assert.deepEqual(fresh.reasons, ["missing-solo-history", "missing-flex-history"]);
  input.history.observedAt = new Date(input.nowMs - 300000).toISOString();
  assert.ok(inspectGeneralProjection(input).stale);
});

test("offline local times accept leap day without assigning a year and reject impossible calendar or clock values", () => {
  const input = generalInput();
  const game = input.history.data.games.at(-1);
  for (const value of ["01-01 00:00", "02-29 23:59", "04-30 09:30", "12-31 12:00"]) {
    game.playedLocalTime = value;
    assert.equal(inspectGeneralProjection(input).status, "compatible");
    assert.equal(game.playedAt, null);
  }
  for (const value of [null, 0, "00-01 00:00", "13-01 00:00", "01-00 00:00", "02-30 00:00",
    "04-31 00:00", "01-01 24:00", "01-01 12:60", "1-01 00:00", "01-01 0:00", "01-01 00:00:00"]) {
    game.playedLocalTime = value;
    assert.equal(inspectGeneralProjection(input).reason, "invalid_card");
  }
});

test("offline inspection distinguishes absent and partial sections, unknown ranks and incompatible grants", () => {
  const input = generalInput();
  for (const section of ["profile", "history"]) {
    assert.deepEqual(inspectGeneralProjection({ ...input, [section]: null }), {
      status: "incompatible", officialRefreshEligible: false, reason: "missing-" + section,
    });
    for (const patch of [{ visibility: "deepward" }, { availability: "withdrawn" }, { availability: "restricted" }]) {
      const restricted = inspectGeneralProjection({ ...input, [section]: { ...input[section], ...patch } });
      assert.equal(restricted.reason, "restricted");
      assert.equal(restricted.officialRefreshEligible, false);
    }
  }
  input.history.completeness = "partial";
  input.history.coverage.total++;
  delete input.profile.data.ranks;
  const partial = inspectGeneralProjection(input);
  assert.equal(partial.status, "compatible");
  for (const reason of ["partial-history", "missing-solo-rank", "missing-flex-rank"]) assert.ok(partial.reasons.includes(reason));
  assert.equal(partial.officialRefreshEligible, false);
});

test("offline inspection rejects mismatched evidence and malformed tails without echoing values", () => {
  for (const mutate of [
    x => { x.target.playerId = "other"; },
    x => { x.target.riotId = "Other#ID"; },
    x => { x.target.server = "super"; },
    x => { x.history.data.playerId = "other"; },
    x => { x.profile.data.server = "super"; },
    x => { x.profile.data.scoutingTag = "private"; },
    x => { x.profile.data.verified = false; },
    x => { x.profile.source = "other"; },
    x => { x.history.transport = "browser"; },
    x => { x.history.observedAt = new Date(x.nowMs + 1000).toISOString(); },
    x => { x.history.schemaVersion = "2"; },
    x => { x.history.coverage.queue = "solo"; },
    x => { x.history.coverage.total++; },
    x => { x.history.coverage.observed--; },
    x => { x.profile.data.ranks.push({ ...x.profile.data.ranks[0] }); },
    x => { x.profile.data.ranks[0].wins = -1; },
    x => { delete x.profile.data.ranks[0].lp; },
    x => { x.history.data.games.at(-1).id = "game-0"; },
    x => { x.history.data.games.at(-1).won = 1; },
    x => { x.history.data.games.at(-1).deaths = -1; },
    x => { x.history.data.games.at(-1).items = [0, "unknown"]; },
    x => { x.history.data.games.at(-1).playedAt = "invalid"; },
    x => { x.history.data.games.at(-1).queue = "ranked"; },
  ]) {
    const input = generalInput();
    mutate(input);
    const result = inspectGeneralProjection(input);
    assert.equal(result.status, "incompatible");
    assert.equal(result.officialRefreshEligible, false);
    assert.doesNotMatch(JSON.stringify(result), /private|Synthetic|fixture-bound|game-/);
  }
});

test("the official receipt reader still rejects a general window, missing rank or null metric", async () => {
  for (const mutate of [
    fact => { if (fact.section === "history") fact.coverage.queue = "all"; },
    fact => { if (fact.section === "profile") fact.data.ranks.pop(); },
    fact => { if (fact.section === "profile") fact.data.ranks[0].lp = null; },
    fact => { if (fact.section === "history") fact.data.games.at(-1).won = null; },
  ]) {
    const { read } = fixture({ change(fact) { mutate(fact); return fact; } });
    await assert.rejects(read(job), { code: "invalid_evidence" });
  }
});
