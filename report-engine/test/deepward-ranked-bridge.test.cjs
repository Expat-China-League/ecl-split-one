"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");
const { createDeepwardRankedLookup } = require("../deepward-ranked-bridge.cjs");
const { checkRankedVisibility, visibilityQueries } = require("../deepward-ranked-visibility.cjs");
const { observeRankedPerformance } = require("../deepward-performance.cjs");
const { EventEmitter } = require("node:events");
const { createGameFinderBrokerRequestHandler } = require("../game-finder-broker-server.cjs");

const secret = "synthetic-deepward-secret";
const subject = { riotId: "Synthetic Player#Ionia", areaId: 1 };
const openId = "verified-test-subject";
const authorization = `Bearer ${secret}`;

function rankedResponse({ riotId, areaId }) {
  const battleInfo = { nameInfoNew: riotId, areaId, openId, historyVisibility: "public", internalField: "redact" };
  return {
    profile: {
      code: 1,
      battleInfo: {
        ...battleInfo, level: 87,
        mapOneInfoList: [{ type: "solo", tier: "Diamond", winPoint: 22, internalField: "redact" }],
      },
      data: [{ gameId: "unfiltered-game" }],
      otherData: "redact",
    },
    histories: {
      SOLO_DUO: {
        code: 1, battleInfo,
        data: [
          { gameId: "solo-1", queueId: 420, visibility: "public", championId: 103, gameCreation: 1741401131000, position: "MID", details: [{ name: "redact" }] },
          { gameId: "private-game", queueId: 420, visibility: "private", championId: 1, gameCreation: 1741401131000 },
          { gameId: "unknown-game", queueId: 420, championId: 2 },
          { gameId: "custom-game", gameType: "CUSTOM_GAME", visibility: "public" },
          { gameId: "wrong-queue", queueId: 440, visibility: "public" },
        ],
      },
      FLEX: {
        code: 1, battleInfo,
        data: [{ gameId: "flex-1", queue_id: 440, visibility: "public", championId: "103", isWin: 1 }],
      },
    },
  };
}

function nativeRankedResponse(query) {
  const result = rankedResponse(query);
  for (const envelope of [result.profile, ...Object.values(result.histories)]) {
    envelope.publicInfo = "公开";
    envelope.battleInfo = { ...envelope.battleInfo };
    delete envelope.battleInfo.historyVisibility;
  }
  return result;
}

function request(body = subject, auth = authorization) {
  return { authorization: auth, readBody: async () => body };
}

async function diagnose(payload) {
  let calls = 0;
  const event = await checkRankedVisibility(subject, async (query, { includePerformance, observeHistory }) => {
    ++calls;
    assert.deepEqual(query, subject);
    assert.equal(includePerformance, false);
    observeHistory(1, payload.profile);
    observeHistory(2, payload.histories.SOLO_DUO);
    observeHistory(3, payload.histories.FLEX);
    return payload;
  });
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(event), /Synthetic|verified-test-subject|redact|solo-1|flex-1|Diamond/);
  return event;
}

test("visibility check distinguishes ambiguous, explicit and missing native markers", async () => {
  for (const [value, label] of [["未知", "unknown"], ["不公开", "non_public"], ["私密", "private"],
    [null, "null"], ["redact", "other"], [{ token: "redact" }, "other"]]) {
    const payload = nativeRankedResponse(subject);
    payload.histories.SOLO_DUO.publicInfo = value;
    payload.histories.FLEX.data = [];
    const event = await diagnose(payload);
    assert.equal(event.outcome, "provider_visibility");
    assert.equal(event.profile.publicInfo, "public");
    assert.equal(event.solo.publicInfo, label);
    assert.equal(event.flex.data, "empty");
    assert.equal(event.flex.verified, true);
  }
  const payload = nativeRankedResponse(subject);
  delete payload.profile.publicInfo;
  payload.profile.battleInfo.publicInfo = null;
  const event = await diagnose(payload);
  assert.equal(event.profile.publicInfo, "missing");
  assert.equal(event.profile.subjectPublicInfo, "null");
  assert.equal(event.outcome, "projected");
});

test("verified histories can contain rows while all three visibility labels are unknown", async () => {
  const payload = nativeRankedResponse(subject);
  for (const envelope of [payload.profile, ...Object.values(payload.histories)]) envelope.publicInfo = "未知";
  const event = await diagnose(payload);
  for (const scope of [event.profile, event.solo, event.flex]) {
    assert.equal(scope.verified, true);
    assert.equal(scope.data, "rows");
    assert.equal(scope.publicInfo, "unknown");
    assert.equal(scope.subjectFlags, "missing");
  }
  assert.equal(event.outcome, "provider_visibility");
  const lookup = createDeepwardRankedLookup({ secret, lookupRanked: () => payload });
  await assert.rejects(lookup(request()), { status: 502, code: "provider_visibility" });
});

test("diagnostic reports conflicts without changing projection or disclosing data", async () => {
  const payload = nativeRankedResponse(subject);
  payload.profile.battleInfo.private = true;
  payload.histories.SOLO_DUO.historyVisibility = "redact";
  payload.histories.FLEX.battleInfo.isHidden = { text: "redact" };
  const copy = structuredClone(payload);
  const event = await diagnose(payload);
  assert.equal(event.profile.subjectFlags, "explicit_restriction");
  assert.equal(event.solo.flags, "unrecognized");
  assert.equal(event.flex.subjectFlags, "malformed");
  assert.equal(event.outcome, "provider_malformed");
  assert.deepEqual(payload, copy);
});

test("a mismatched queue, server or missing subject cannot verify privacy for the player", async () => {
  for (const patch of [{ openId: "other-player" }, { areaId: 31 }, { nameInfoNew: "Other#Tag" }, null]) {
    const payload = nativeRankedResponse(subject);
    payload.histories.FLEX.publicInfo = "私密";
    payload.histories.FLEX.battleInfo = patch && { ...payload.histories.FLEX.battleInfo, ...patch };
    const event = await diagnose(payload);
    assert.equal(event.flex.verified, false);
    assert.equal(event.outcome, "identity_mismatch");
  }
});

test("visibility check keeps partial evidence and suppresses raw failures", async () => {
  const event = await checkRankedVisibility(subject, async (_, { observeHistory }) => {
    observeHistory(1, nativeRankedResponse(subject).profile);
    observeHistory(2, { code: 1, battleInfo: null, publicInfo: "未知", data: null });
    throw Object.assign(new Error("redact"), { code: "redact" });
  });
  assert.equal(event.solo.verified, false);
  assert.equal(event.solo.data, "null");
  assert.equal(event.flex, null);
  assert.equal(event.outcome, "lookup_failed");
  assert.doesNotMatch(JSON.stringify(event), /redact|Synthetic/);
});

test("visibility CLI accepts only one or two full identifiers and a supported server", () => {
  const query = ["--check-player", subject.riotId];
  const end = ["--area-id", "1", "--ranked-visibility"];
  assert.deepEqual(visibilityQueries([...query, ...query, ...end]), [subject, subject]);
  assert.deepEqual(visibilityQueries([...query, ...end]), [subject]);
  for (const args of [[...query, ...query, ...query, ...end], [...query, "--probe-network", ...end],
    [...query, "--check-player", "invalid", ...end], [...query, "--area-id", "2", end[2]]]) {
    assert.throws(() => visibilityQueries(args));
  }
});

test("projects native KDA, duration and verified numeric career fields without returning markup", async () => {
  const page = new EventEmitter();
  const origin = "https://provider.example";
  const watch = observeRankedPerformance(page, origin + "/vippc.html");
  const reply = (subjectId, fields) => page.emit("response", {
    ok: () => true, request: () => ({ method: () => "GET" }),
    url: () => origin + "/lzyumi/lol/info/getPlayerRecentStat?openId=" + subjectId,
    json: async () => ({ code: 1, publicInfo: "未知", data: { recentState: fields, gameCareer: { total_kills: 17 } } }),
  });
  reply("other", { kda: 7 });
  reply("hidden", { kda: 4, private: true });
  assert.equal(await watch.read(openId), null);
  assert.equal(await watch.read("hidden"), null);
  reply(openId, { kda: 2.7, kill_30days: 0, last_game_id: 1000, unknown: "redact" });
  const payload = nativeRankedResponse(subject);
  payload.profile.battleInfo.iconId = 12;
  payload.performance = await watch.read(openId);
  watch.close();
  assert.equal(page.listenerCount("response"), 0);
  const [game, hidden] = payload.histories.SOLO_DUO.data;
  game.title = "单双(英雄联盟)- 用时23分4秒<br>10.00(5-2-8)";
  hidden.title = game.title;
  const lookup = createDeepwardRankedLookup({ secret, lookupRanked: () => payload });
  const projected = await lookup(request());
  assert.equal(projected.histories.SOLO_DUO.data[0].scoreInfo, "5/2/8");
  assert.equal(projected.histories.SOLO_DUO.data[0].gameTime, 1384);
  assert.equal(projected.histories.SOLO_DUO.data[1].scoreInfo, undefined);
  assert.equal(projected.profile.battleInfo.iconId, 12);
  assert.deepEqual(projected.profile.battleInfo.performance, {
    recent: { kda: 2.7, kill_30days: 0 }, career: { total_kills: 17 },
  });
  assert.doesNotMatch(JSON.stringify(projected), /<br>|last_game_id|redact/);
  payload.profile.battleInfo.hidden = true;
  assert.equal((await lookup(request())).profile.battleInfo.performance, undefined);
});

test("returns only independently verified ranked fields and provider-supplied visibility", async () => {
  const search = createDeepwardRankedLookup({ secret, lookupRanked: rankedResponse });
  const result = await search(request());
  assert.equal(result.profile.battleInfo.openId, openId);
  assert.equal(result.profile.battleInfo.level, 87);
  assert.equal(result.profile.battleInfo.historyVisibility, "public");
  assert.deepEqual(result.profile.battleInfo.mapOneInfoList, [{ type: "solo", tier: "Diamond", winPoint: 22 }]);
  assert.deepEqual(result.profile.data, []);
  assert.deepEqual(result.histories.SOLO_DUO.data, [
    { gameId: "solo-1", queueId: 420, visibility: "public", championId: 103, gameCreation: 1741401131000, position: "MID" },
    { gameId: "private-game", queueId: 420, visibility: "private" },
    { gameId: "unknown-game", queueId: 420 },
  ]);
  assert.deepEqual(result.histories.FLEX.data, [
    { gameId: "flex-1", queue_id: 440, visibility: "public", championId: "103", isWin: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /redact/);
});

test("withholds unverified profile and history data and retains explicit privacy flags", async () => {
  const search = createDeepwardRankedLookup({
    secret,
    lookupRanked(query) {
      const payload = rankedResponse(query);
      delete payload.profile.battleInfo.historyVisibility;
      payload.histories.FLEX.isHidden = true;
      return payload;
    },
  });
  const result = await search(request());
  assert.equal(result.profile.battleInfo.historyVisibility, undefined);
  assert.equal(result.profile.battleInfo.level, undefined);
  assert.deepEqual(result.profile.battleInfo.mapOneInfoList, []);
  assert.equal(result.histories.FLEX.isHidden, true);
  assert.deepEqual(result.histories.SOLO_DUO.data, []);
  assert.deepEqual(result.histories.FLEX.data, []);
});

test("keeps the native public label on each independently verified envelope", async () => {
  const search = createDeepwardRankedLookup({
    secret,
    lookupRanked(query) {
      const payload = nativeRankedResponse(query);
      delete payload.histories.SOLO_DUO.data[0].visibility;
      delete payload.histories.FLEX.data[0].visibility;
      payload.histories.SOLO_DUO.data.push(
        { gameId: "row-with-native-restriction", publicInfo: "不公开", championId: 9 },
        { gameId: "row-with-native-public-label", publicInfo: "公开", championId: 10 },
        { gameId: "row-with-hidden-flag", hidden: true, championId: 11 },
        { gameId: "row-with-unknown-flag", visibility: "unknown", championId: 12 },
      );
      return payload;
    },
  });
  const result = await search(request());
  assert.equal(result.profile.publicInfo, "公开");
  assert.equal(result.profile.battleInfo.publicInfo, undefined);
  assert.equal(result.profile.battleInfo.historyVisibility, undefined);
  assert.equal(result.profile.battleInfo.level, 87);
  assert.equal(result.histories.SOLO_DUO.publicInfo, "公开");
  assert.equal(result.histories.FLEX.publicInfo, "公开");
  assert.deepEqual(result.histories.SOLO_DUO.data, [
    { gameId: "solo-1", queueId: 420, championId: 103, gameCreation: 1741401131000, position: "MID" },
    { gameId: "private-game", queueId: 420, visibility: "private" },
    { gameId: "unknown-game", queueId: 420, championId: 2 },
    { gameId: "row-with-native-public-label", championId: 10 },
    { gameId: "row-with-hidden-flag", hidden: true },
    { gameId: "row-with-unknown-flag", visibility: "unknown" },
  ]);
  assert.deepEqual(result.histories.FLEX.data, [{ gameId: "flex-1", queue_id: 440, championId: "103", isWin: 1 }]);
  assert.doesNotMatch(JSON.stringify(result), /redact|row-with-native-restriction/);
});

test("a native public envelope never overrides an explicit restriction", async () => {
  const search = createDeepwardRankedLookup({
    secret,
    lookupRanked(query) {
      const payload = nativeRankedResponse(query);
      payload.profile.battleInfo.visibility = "private";
      payload.histories.FLEX.historyVisibility = "unknown";
      return payload;
    },
  });
  const result = await search(request());
  assert.equal(result.profile.publicInfo, "公开");
  assert.equal(result.profile.battleInfo.visibility, "private");
  assert.equal(result.profile.battleInfo.level, undefined);
  assert.deepEqual(result.profile.battleInfo.mapOneInfoList, []);
  assert.equal(result.histories.FLEX.historyVisibility, "unknown");
  assert.deepEqual(result.histories.FLEX.data, []);
  assert.deepEqual(result.histories.SOLO_DUO.data, []);
});

test("other native labels fail closed and a legacy row cannot declare the envelope public", async () => {
  for (const label of [null, true, "public", " 公开", "公开 ", "不公开"]) {
    const search = createDeepwardRankedLookup({
      secret,
      lookupRanked(query) {
        const payload = rankedResponse(query);
        payload.histories.FLEX.publicInfo = label;
        return payload;
      },
    });
    await assert.rejects(search(request()), { code: "provider_visibility" });
  }
  const legacy = createDeepwardRankedLookup({
    secret,
    lookupRanked(query) {
      const payload = rankedResponse(query);
      payload.histories.FLEX.data = [{ gameId: "row-from-legacy", publicInfo: "公开", championId: 9 }];
      return payload;
    },
  });
  const result = await legacy(request());
  assert.equal(result.histories.FLEX.publicInfo, undefined);
  assert.deepEqual(result.histories.FLEX.data, [{ gameId: "row-from-legacy" }]);
});

test("a wrong or missing identity in either queue fails the whole verified response", async () => {
  for (const badIdentity of [{ openId: "different" }, { areaId: 31 }, { nameInfoNew: "Different#Ionia" }, { nameInfoNew: undefined }]) {
    const search = createDeepwardRankedLookup({
      secret,
      lookupRanked(query) {
        const payload = rankedResponse(query);
        payload.histories.FLEX.battleInfo = { ...payload.histories.FLEX.battleInfo, ...badIdentity };
        return payload;
      },
    });
    await assert.rejects(search(request()), { code: "identity_mismatch" });
  }
});

test("malformed queues do not become empty histories", async () => {
  for (const invalid of [undefined, { gameId: "not-an-array" }, [{ visibility: "public" }]]) {
    const search = createDeepwardRankedLookup({
      secret,
      lookupRanked(query) {
        const payload = rankedResponse(query);
        payload.histories.FLEX.data = invalid;
        return payload;
      },
    });
    await assert.rejects(search(request()), { code: "provider_malformed" });
  }
});

test("requires its own bearer before reading requests, and bounds provider work", async () => {
  let time = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const search = createDeepwardRankedLookup({
    secret,
    now: () => time,
    async lookupRanked(query) { calls += 1; await gate; return rankedResponse(query); },
  });
  await assert.rejects(search({ authorization: secret, readBody: assert.fail }), { code: "unauthorized" });
  await assert.rejects(search({ authorization: "Bearer synthetic-game-finder-secret", readBody: assert.fail }), { code: "unauthorized" });
  await assert.rejects(search(request({ riotId: "NoTag", areaId: 1 })), { code: "invalid_identity" });
  await assert.rejects(search(request({ ...subject, areaId: 4 })), { code: "invalid_server" });
  const first = search(request());
  await assert.rejects(search(request()), { code: "rate_limited", retryAfterSeconds: 5 });
  assert.equal(calls, 1);
  release();
  await first;
  await search(request({ ...subject, areaId: 31 }));
  await assert.rejects(search(request()), { code: "rate_limited", retryAfterSeconds: 60 });
  time += 60_000;
  await search(request());
  assert.equal(calls, 3);
});

test("the shared listener serves the new route only when enabled", async (t) => {
  const searchDeepwardRanked = createDeepwardRankedLookup({ secret, lookupRanked: rankedResponse });
  const finder = { secret: "synthetic-game-finder-secret", findCustomGames: assert.fail };
  const enabled = createGameFinderBrokerRequestHandler({ searchDeepwardRanked });
  const disabled = createGameFinderBrokerRequestHandler(finder);
  let handler = disabled;
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const body = JSON.stringify(subject);
  const headers = { authorization, "content-type": "application/json" };
  const post = { method: "POST", headers, body };
  assert.equal((await fetch(`${origin}/deepward/ranked`, post)).status, 404);
  handler = enabled;
  assert.equal((await fetch(`${origin}/game-finder/search`, post)).status, 503);
  assert.equal((await fetch(`${origin}/deepward/ranked`)).status, 405);
  assert.equal((await fetch(`${origin}/deepward/ranked`, { ...post, headers: {}, body: "bad value" })).status, 401);
  const response = await fetch(`${origin}/deepward/ranked`, post);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
  assert.equal((await response.json()).profile.battleInfo.openId, openId);
});

test("visibility CLI makes only ranked reads and prints one anonymous line per lookup", async (t) => {
  const attempts = [];
  const provider = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const filter = Number(url.searchParams.get("filter"));
    attempts.push([req.method, url.pathname, filter]);
    const ranked = nativeRankedResponse(subject);
    if (attempts.length <= 3) ranked.profile.publicInfo = "不公开";
    ranked.histories.FLEX.data = null;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([null, ranked.profile, ranked.histories.SOLO_DUO, ranked.histories.FLEX][filter]));
  });
  await new Promise((resolve, reject) => provider.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());
  const origin = "http://127.0.0.1:" + provider.address().port;
  const child = spawn(process.execPath, ["worker.js", "--check-player", subject.riotId,
    "--check-player", subject.riotId, "--area-id", "1", "--ranked-visibility"], {
    cwd: path.resolve(__dirname, ".."), timeout: 5000,
    env: {
      ...process.env, ECL_SITE_URL: origin, REPORT_ENGINE_DEBUG_LZYUMI: "true", NO_PROXY: "127.0.0.1",
      REPORT_ENGINE_LZYUMI_BASE: origin + "/lzyumi/lol",
      REPORT_ENGINE_LZYUMI_TOKENSTR: "synthetic-provider-credential", REPORT_ENGINE_FETCH_MODE: "direct",
    },
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  assert.equal(await new Promise((resolve) => child.once("close", resolve)), 0);
  assert.equal(stderr, "");
  assert.doesNotMatch(stdout, /redact|Synthetic|verified-test-subject|credential|solo-1|flex-1/i);
  const events = stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.deepEqual(events.map((event) => event.outcome), ["provider_visibility", "projected"]);
  assert.equal(events[0].profile.publicInfo, "non_public");
  assert.equal(events[1].flex.data, "null");
  assert.deepEqual(attempts, [1, 2, 3, 1, 2, 3].map((filter) => ["GET", "/lzyumi/lol/info", filter]));
});

test("the Report Engine route verifies each queue and caps all upstream attempts", async (t) => {
  const attempts = [];
  let failFlex = false;
  let eclWrites = 0;
  const provider = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    let payload = { job: null };
    if (url.pathname === "/lzyumi/lol/info") {
      const filter = Number(url.searchParams.get("filter"));
      const nickname = url.searchParams.get("nickname").replaceAll("*~*~*", "#");
      const requestedOpenId = url.searchParams.get("openId");
      attempts.push({ filter, nickname, requestedOpenId });
      const ranked = rankedResponse(subject);
      const exact = { 1: ranked.profile, 2: ranked.histories.SOLO_DUO, 3: ranked.histories.FLEX }[filter];
      if (nickname === subject.riotId) payload = failFlex && filter === 3 ? { code: 7 } : exact;
      else if (requestedOpenId) payload = { ...exact, battleInfo: { openId, areaId: subject.areaId } };
      else payload = { code: 2 };
    } else if (req.method === "POST") {
      eclWrites += 1;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  await new Promise((resolve, reject) => provider.once("error", reject).listen(0, "127.0.0.1", resolve));
  const providerBase = `http://127.0.0.1:${provider.address().port}`;
  t.after(() => new Promise((resolve) => provider.close(resolve)));

  const port = http.createServer();
  await new Promise((resolve, reject) => port.once("error", reject).listen(0, "127.0.0.1", resolve));
  const bridgePort = port.address().port;
  await new Promise((resolve) => port.close(resolve));
  const child = spawn(process.execPath, ["worker.js"], {
    cwd: path.resolve(__dirname, ".."),
    env: {
      ...process.env,
      ECL_FEATURE_FLAG_PROVIDER: "environment",
      ECL_SITE_URL: providerBase,
      ECL_REPORT_ENGINE_SECRET: "synthetic-job-secret",
      CHINA_STATS_BROKER_ENABLED: "false",
      LZYUMI_VIEWER_REFRESH_ENABLED: "false",
      LZYUMI_OWNER_WORKER_REFRESH_ENABLED: "false",
      REPORT_ENGINE_DEEPWARD_RANKED_SECRET: secret,
      REPORT_ENGINE_MATCH_SOURCE: "lzyumi",
      REPORT_ENGINE_LZYUMI_BASE: `${providerBase}/lzyumi/lol`,
      REPORT_ENGINE_LZYUMI_TOKENSTR: "synthetic-provider-credential",
      REPORT_ENGINE_FETCH_MODE: "direct",
      REPORT_ENGINE_LZYUMI_CODE_7_BACKOFF_MS: "1",
      REPORT_ENGINE_LZYUMI_CODE_7_RETRIES: "2",
      PORT: String(bridgePort),
      NO_PROXY: "127.0.0.1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stopped = new Promise((resolve) => child.once("close", resolve));
  t.after(async () => { child.kill(); await stopped; });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Report Engine test listener did not start.")), 5_000);
    child.once("exit", () => { clearTimeout(timeout); reject(new Error("Report Engine test process exited.")); });
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("broker listening on port")) { clearTimeout(timeout); resolve(); }
    });
  });
  const bridgeUrl = `http://127.0.0.1:${bridgePort}/deepward/ranked`;
  const options = { method: "POST", headers: { authorization }, body: JSON.stringify(subject) };
  const response = await fetch(bridgeUrl, options);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.histories.SOLO_DUO.data[0].gameId, "solo-1");
  assert.equal(result.histories.FLEX.data[0].gameId, "flex-1");
  assert.deepEqual(attempts.map(({ filter }) => filter), [1, 1, 2, 2, 2, 3, 3, 3]);
  assert.equal(attempts[2].requestedOpenId, openId);
  assert.equal(attempts[4].nickname, subject.riotId);
  assert.equal(eclWrites, 0);

  attempts.length = 0;
  failFlex = true;
  const failed = await fetch(bridgeUrl, options);
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).code, "provider_unavailable");
  assert.equal(attempts.length, 8);
  assert.equal(eclWrites, 0);
});
