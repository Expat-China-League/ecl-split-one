"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { bindNativeDetailResponse, createDeepwardRankedDetail, createDeepwardRankedMatchProofs } = require("../deepward-ranked-detail.cjs");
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

const nativeEndpoint = "https://example.invalid/lzyumi/lol/info/findOrderDetailInfoAll";

function nativeResponse({ query = input, update = () => {}, editUrl = () => {} } = {}) {
  const response = makeRankedDetail();
  response.publicInfo = "未知";
  for (const field of ["gameId", "queueId", "gameCreation", "gameTime"]) delete response.data[field];
  response.data.teamDetails[0].win = "Win";
  response.data.teamDetails[1].win = "Fail";
  response.data.wgBattleDetailInfo[9].win = "LoseLeaver";
  update(response);
  const url = new URL(nativeEndpoint);
  for (const key of ["gameId", "openId", "areaId"]) url.searchParams.set(key, query[key]);
  editUrl(url);
  return bindNativeDetailResponse(response, url, nativeEndpoint, query);
}

function rankedResult() {
  const profile = {
    code: 1, publicInfo: "公开",
    battleInfo: { nameInfoNew: input.riotId, openId: input.openId, areaId: input.areaId },
  };
  const game = { gameId: input.gameId, championId: 103, isWin: 1, scoreInfo: "7/2/6", gameTime: 1637,
    titleTime: "12-10 17:30", position: "MID" };
  return { profile, histories: { SOLO_DUO: { ...profile, data: [game] }, FLEX: { ...profile, data: [] } } };
}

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

test("returns all supplied roster names without foreign provider IDs or invented visibility flags", async () => {
  const search = createDeepwardRankedDetail({ secret, lookupDetail: async () => makeRankedDetail(), run: action });
  const result = await search(request("full"));
  const { data } = result.detail;
  assert.equal(result.state, "ready");
  assert.equal(data.visibility, "public");
  assert.equal(data.wgBattleDetailInfo.length, 10);
  assert.equal(data.wgBattleDetailInfo[0].nickNameStr, input.riotId);
  assert.equal(data.wgBattleDetailInfo[1].nickNameStr, "Fixture Roster 1#EUW");
  assert.equal(data.wgBattleDetailInfo[1].identityVisibility, "public");
  assert.equal(data.wgBattleDetailInfo[2].identityVisibility, undefined);
  assert.equal(data.wgBattleDetailInfo.filter((p) => p.nickNameStr).length, 10);
  assert.ok(data.wgBattleDetailInfo[1].openIdNow.startsWith("participant-"));
  assert.equal(new Set(data.wgBattleDetailInfo.map((player) => player.openIdNow)).size, 10);
  assert.doesNotMatch(JSON.stringify(result), /fixture-foreign|redact-/);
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

test("uses exact public history and a provider response URL to verify native detail", async () => {
  const matchProofs = createDeepwardRankedMatchProofs();
  matchProofs.remember(input, rankedResult());
  const search = createDeepwardRankedDetail({ secret, matchProofs, lookupDetail: async () => nativeResponse(), run: action });
  assert.deepEqual(await search(request("preview")), {
    state: "ready",
    preview: { kills: 7, deaths: 2, assists: 6, items: [6655, 3020, 3157, 0, 0, 0, 3340],
      role: "MID", durationSeconds: 1637, playedAt: null },
  });
  const { detail } = await search(request("full"));
  assert.equal(detail.data.gameId, input.gameId);
  assert.equal(detail.data.queueId, input.queueId);
  assert.equal(detail.data.wgBattleDetailInfo.length, 10);
  assert.equal(detail.data.wgBattleDetailInfo[9].win, "loss");
  assert.equal(detail.data.wgBattleDetailInfo[9].nickNameStr, "Fixture Roster 9#EUW");
  assert.doesNotMatch(JSON.stringify(detail), /LoseLeaver|fixture-foreign|redact-/);
});

test("native rosters retain verified stats when individual Riot IDs are missing, restricted or ambiguous", async () => {
  const matchProofs = createDeepwardRankedMatchProofs();
  matchProofs.remember(input, rankedResult());
  const lookupDetail = async () => nativeResponse({ update(response) {
    const players = response.data.wgBattleDetailInfo;
    players[1].identityVisibility = "private";
    players[2].identityVisibility = "hidden";
    delete players[3].nickNameStr;
    players[4].nickNameStr = "no tag";
    players[5].translateAreaId = 31;
    players[6].nickNameStr = players[7].nickNameStr.toUpperCase();
    players[8].nickNameStr = input.riotId;
    delete players[9].nickNameStr;
    players[9].nickName = "测试名字#56789";
  } });
  const search = createDeepwardRankedDetail({ secret, matchProofs, lookupDetail, run: action });
  const { detail } = await search(request("full"));
  const players = detail.data.wgBattleDetailInfo;
  assert.equal(players.length, 10);
  assert.deepEqual(players.map((p) => p.nickNameStr).filter(Boolean), [input.riotId, "测试名字#56789"]);
  assert.ok(players.every((p) => p.scoreInfo === "7/2/6"));
  assert.doesNotMatch(JSON.stringify(detail), /fixture-foreign|Fixture Roster/);
});

test("native match proof cannot bypass identity, queue or response binding", async () => {
  const matchProofs = createDeepwardRankedMatchProofs();
  matchProofs.remember(input, rankedResult());
  const search = createDeepwardRankedDetail({ secret, matchProofs,
    lookupDetail: async () => assert.fail("the approved public history must contain the requested match first"), run: action });
  for (const override of [{ gameId: "other-match" }, { openId: "other-player" }, { queueId: 440 }]) {
    assert.deepEqual(await search(request("preview", override)), { state: "unavailable" });
  }
  for (const editUrl of [
    (url) => { url.host = "elsewhere.invalid"; },
    (url) => { url.pathname = "/elsewhere/findOrderDetailInfoAll"; },
    (url) => { url.searchParams.set("gameId", "another-game"); },
    (url) => { url.searchParams.append("gameId", input.gameId); },
    (url) => { url.searchParams.set("openId", "another-subject"); },
    (url) => { url.searchParams.delete("areaId"); },
  ]) {
    assert.equal(nativeResponse({ editUrl }), null);
  }
  const wronglyBound = createDeepwardRankedDetail({ secret, matchProofs,
    lookupDetail: async () => nativeResponse({ query: { ...input, gameId: "other-match" } }), run: action });
  assert.deepEqual(await wronglyBound(request("full")), { state: "unavailable" });
  const unproved = createDeepwardRankedDetail({ secret, lookupDetail: async () => nativeResponse(), run: action });
  assert.deepEqual(await unproved(request("full")), { state: "unavailable" });
});

test("native detail rejects contradictory scores, champions, outcomes and privacy", async () => {
  const matchProofs = createDeepwardRankedMatchProofs();
  matchProofs.remember(input, rankedResult());
  for (const update of [
    (response) => { response.data.wgBattleDetailInfo[0].scoreInfo = "8/2/6"; },
    (response) => { response.data.wgBattleDetailInfo[0].detailChampionId = 75; },
    (response) => { response.data.wgBattleDetailInfo[0].win = "Fail"; },
    (response) => { response.data.wgBattleDetailInfo[9].win = "Win"; },
    (response) => { response.data.wgBattleDetailInfo[9].private = true; },
    (response) => { response.data.wgBattleDetailInfo[0].areaId = 31; },
    (response) => { response.data.teamDetails[1].totalKills = 88; },
    (response) => { response.data.queueId = 440; },
    (response) => { response.data.gameId = "unexpected-id"; },
    (response) => { response.publicInfo = "unrecognized"; },
  ]) {
    const search = createDeepwardRankedDetail({ secret, matchProofs, lookupDetail: async () => nativeResponse({ update }), run: action });
    assert.deepEqual(await search(request("full")), { state: "unavailable" });
  }
  const update = (response) => { response.data.visibility = "hidden"; };
  const search = createDeepwardRankedDetail({ secret, matchProofs, lookupDetail: async () => nativeResponse({ update }), run: action });
  assert.deepEqual(await search(request("full")), { state: "withheld" });
});

test("refreshes expired proof once and refuses non-public or ambiguous history before opening detail", async () => {
  let now = 0;
  const matchProofs = createDeepwardRankedMatchProofs({ now: () => now, ttlMs: 100 });
  let freshLookups = 0;
  let detailLookups = 0;
  let result = rankedResult();
  const search = createDeepwardRankedDetail({ secret, matchProofs, run: action,
    lookupHistory: async () => { freshLookups += 1; return result; },
    lookupDetail: async () => { detailLookups += 1; return nativeResponse(); },
  });
  assert.equal((await search(request("preview"))).state, "ready");
  assert.equal((await search(request("preview"))).state, "ready");
  assert.equal(freshLookups, 1);
  now = 100;
  result = rankedResult();
  result.histories.SOLO_DUO.publicInfo = "未知";
  assert.equal((await search(request("preview"))).state, "unavailable");
  assert.equal(freshLookups, 2);
  assert.equal(detailLookups, 2);
  const replay = rankedResult();
  replay.histories.FLEX.data = replay.histories.SOLO_DUO.data;
  matchProofs.remember(input, replay);
  assert.equal((await search(request("full"))).state, "unavailable");
  assert.equal(detailLookups, 2);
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
