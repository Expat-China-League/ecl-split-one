"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createDeepwardRankedDetail } = require("../deepward-ranked-detail.cjs");
const { createDeepwardRequestGate } = require("../deepward-ranked-bridge.cjs");
const { createGameFinderBrokerRequestHandler } = require("../game-finder-broker-server.cjs");
const { makeRankedDetail } = require("./fixtures/deepward-ranked-detail.cjs");

const secret = "synthetic-detail-test";
const input = { riotId: "River Fixture#DW", areaId: 1, openId: "fixture-subject", gameId: "fixture-ranked", queueId: 420 };
const action = (_, run) => run();
const request = (mode, options = {}, authorization = "Bearer " + secret) => ({
  authorization,
  readBody: async () => ({ ...input, mode, ...options }),
});

test("returns only the verified subject's card stats in preview mode", async () => {
  const search = createDeepwardRankedDetail({ secret, lookupDetail: async () => makeRankedDetail(), run: action });
  assert.deepEqual(await search(request("preview")), {
    state: "ready",
    preview: {
      kills: 7, deaths: 2, assists: 6, items: [6655, 3020, 3157, 0, 0, 0, 3340],
      role: "MID", durationSeconds: 1637, playedAt: "2026-12-10T09:30:00.000Z",
    },
  });
});

test("returns a bounded full roster without foreign provider IDs or undisclosed names", async () => {
  const search = createDeepwardRankedDetail({ secret, lookupDetail: async () => makeRankedDetail(), run: action });
  const result = await search(request("full"));
  const { data } = result.detail;
  assert.equal(result.state, "ready");
  assert.equal(data.visibility, "public");
  assert.equal(data.wgBattleDetailInfo.length, 10);
  assert.equal(data.wgBattleDetailInfo[0].nickNameStr, input.riotId);
  assert.equal(data.wgBattleDetailInfo[1].nickNameStr, "Fixture Roster 1#EUW");
  assert.equal(data.wgBattleDetailInfo[2].nickNameStr, undefined);
  assert.ok(data.wgBattleDetailInfo[1].openIdNow.startsWith("participant-"));
  assert.equal(new Set(data.wgBattleDetailInfo.map((player) => player.openIdNow)).size, 10);
  assert.doesNotMatch(JSON.stringify(result), /fixture-foreign|redact-|Fixture Roster [2-9]/);
});

test("requires exact public ranked match, queue, server, and subject before disclosure", async () => {
  for (const alter of [
    (response) => { delete response.publicInfo; },
    (response) => { response.data.gameId = "wrong-game"; },
    (response) => { response.data.queue_id = 440; },
    (response) => { response.data.gameType = "CUSTOM_GAME"; },
    (response) => { response.data.wgBattleDetailInfo[0].translateAreaId = 31; },
    (response) => { response.data.wgBattleDetailInfo[0].nickNameStr = "Wrong#DW"; },
    (response) => { response.data.wgBattleDetailInfo[3].private = true; },
    (response) => { response.data.wgBattleDetailInfo[3].openIdNow = response.data.wgBattleDetailInfo[4].openIdNow; },
  ]) {
    const response = makeRankedDetail();
    alter(response);
    const search = createDeepwardRankedDetail({ secret, lookupDetail: async () => response, run: action });
    assert.deepEqual(await search(request("preview")), { state: "unavailable" });
    assert.deepEqual(await search(request("full")), { state: "unavailable" });
  }
});

test("withholds only an explicitly private result verified for the requested game and subject", async () => {
  const response = makeRankedDetail();
  response.data.visibility = "private";
  const search = createDeepwardRankedDetail({ secret, lookupDetail: async () => response, run: action });
  assert.deepEqual(await search(request("full")), { state: "withheld" });
  assert.deepEqual(await search(request("preview", { areaId: 31 })), { state: "unavailable" });
  delete response.data.wgBattleDetailInfo;
  response.battleInfo = { openId: input.openId, nameInfoNew: input.riotId, areaId: input.areaId };
  assert.deepEqual(await search(request("full")), { state: "withheld" });
  response.battleInfo.nameInfoNew = "Unrelated#DW";
  assert.deepEqual(await search(request("full")), { state: "unavailable" });
});

test("authenticates before reading the body and rejects unsupported requests before lookup", async () => {
  const search = createDeepwardRankedDetail({ secret, lookupDetail: async () => assert.fail("must not call provider"), run: action });
  await assert.rejects(search({ authorization: "Bearer summary-only", readBody: () => assert.fail("must not read body") }),
    { status: 401, code: "unauthorized" });
  await assert.rejects(search(request("everything")), { status: 400, code: "invalid_match" });
  await assert.rejects(search(request("preview", { queueId: 400 })), { status: 400, code: "invalid_match" });
});

test("shares capacity with ranked lookups and reserves room for profiles", async () => {
  let now = 0;
  let finish;
  const run = createDeepwardRequestGate(() => now);
  const search = createDeepwardRankedDetail({ secret, lookupDetail: async () => makeRankedDetail(), run });
  const pending = run("ranked", () => new Promise((resolve) => { finish = resolve; }));
  await assert.rejects(search(request("preview")), { code: "rate_limited", retryAfterSeconds: 5 });
  finish();
  await pending;
  assert.equal((await search(request("preview"))).state, "ready");
  await assert.rejects(run("ranked", () => assert.fail("minute budget exhausted")), { code: "rate_limited", retryAfterSeconds: 60 });
  now += 60_000;
  assert.equal((await search(request("full"))).state, "ready");
  await assert.rejects(search(request("preview")), { code: "rate_limited", retryAfterSeconds: 60 });
  assert.equal(await run("ranked", () => "profile slot available"), "profile slot available");
});

function invoke(handler, path, method = "POST", authorization) {
  return new Promise((resolve) => {
    handler({ url: path, method, headers: { authorization } }, {
      writeHead(status) { this.status = status; },
      end(body) { resolve({ status: this.status, body: JSON.parse(body) }); },
    });
  });
}

test("detail route is disabled unless supplied and has separate access", async () => {
  const ranked = createGameFinderBrokerRequestHandler({ searchDeepwardRanked: async () => ({}) });
  assert.equal((await invoke(ranked, "/deepward/ranked-detail")).status, 404);
  const detail = createGameFinderBrokerRequestHandler({
    searchDeepwardDetail: createDeepwardRankedDetail({ secret, lookupDetail: async () => makeRankedDetail() }),
  });
  assert.equal((await invoke(detail, "/deepward/ranked-detail", "GET")).status, 405);
  assert.equal((await invoke(detail, "/deepward/ranked-detail", "POST", "Bearer summary-only")).status, 401);
});
