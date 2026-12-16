"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { bindNativeDetailResponse, createDeepwardRankedDetail, createDeepwardRankedMatchProofs } = require("../deepward-ranked-detail.cjs");
const { createDeepwardRequestGate, projectRanked } = require("../deepward-ranked-bridge.cjs");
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
  assert.equal(data.visibility, undefined);
  assert.equal(result.detail.publicInfo, "公开");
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

test("requires a successful exact ranked match, queue, server and subject before projection", async () => {
  for (const alter of [
    (response) => { response.code = 6; },
    (response) => { response.data.gameId = "wrong-game"; },
    (response) => { response.data.queue_id = 440; },
    (response) => { response.data.gameType = "CUSTOM_GAME"; },
    (response) => { response.data.wgBattleDetailInfo[0].translateAreaId = 31; },
    (response) => { response.data.wgBattleDetailInfo[0].nickNameStr = "Wrong#DW"; },
    (response) => { response.data.areaId = 31; },
    (response) => { response.data.wgBattleDetailInfo[3].openIdNow = response.data.wgBattleDetailInfo[4].openIdNow; },
  ]) {
    const response = makeRankedDetail();
    alter(response);
    const search = createDeepwardRankedDetail({ secret, lookupDetail: async () => response, run: action });
    assert.deepEqual(await search(request("preview")), { state: "unavailable" });
    assert.deepEqual(await search(request("full")), { state: "unavailable" });
  }
});

test("preserves annotations on a complete authorized result and never invents absent details", async () => {
  const response = makeRankedDetail();
  delete response.publicInfo;
  response.data.visibility = "private";
  const search = createDeepwardRankedDetail({ secret, lookupDetail: async () => response, run: action });
  const result = await search(request("full"));
  assert.equal(result.state, "ready");
  assert.equal(result.detail.publicInfo, undefined);
  assert.equal(result.detail.data.visibility, "private");
  assert.deepEqual(await search(request("preview", { areaId: 31 })), { state: "unavailable" });
  delete response.data.wgBattleDetailInfo;
  response.battleInfo = { openId: input.openId, nameInfoNew: input.riotId, areaId: input.areaId };
  assert.deepEqual(await search(request("full")), { state: "unavailable" });
  response.battleInfo.nameInfoNew = "Unrelated#DW";
  assert.deepEqual(await search(request("full")), { state: "unavailable" });
});

test("uses exact verified history and a provider response URL to verify native detail", async () => {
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
    players[5].identityVisibility = "public";
    players[6].nickNameStr = players[7].nickNameStr.toUpperCase();
    players[8].nickNameStr = input.riotId;
    delete players[9].nickNameStr;
    players[9].nickName = "测试名字#56789";
  } });
  const search = createDeepwardRankedDetail({ secret, matchProofs, lookupDetail, run: action });
  const { detail } = await search(request("full"));
  const players = detail.data.wgBattleDetailInfo;
  assert.equal(players.length, 10);
  assert.equal(players[5].identityVisibility, undefined);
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

test("native detail rejects contradictory scores, champions, outcomes and game IDs", async () => {
  const matchProofs = createDeepwardRankedMatchProofs();
  matchProofs.remember(input, rankedResult());
  for (const update of [
    (response) => { response.data.wgBattleDetailInfo[0].scoreInfo = "8/2/6"; },
    (response) => { response.data.wgBattleDetailInfo[0].detailChampionId = 75; },
    (response) => { response.data.wgBattleDetailInfo[0].win = "Fail"; },
    (response) => { response.data.wgBattleDetailInfo[9].win = "Win"; },
    (response) => { response.data.wgBattleDetailInfo[0].areaId = 31; },
    (response) => { response.data.teamDetails[1].totalKills = 88; },
    (response) => { response.data.queueId = 440; },
    (response) => { response.data.gameId = "unexpected-id"; },
    (response) => { response.code = 8; },
  ]) {
    const search = createDeepwardRankedDetail({ secret, matchProofs, lookupDetail: async () => nativeResponse({ update }), run: action });
    assert.deepEqual(await search(request("full")), { state: "unavailable" });
  }
  const update = (response) => {
    response.publicInfo = "unrecognized";
    response.data.visibility = "hidden";
    response.data.wgBattleDetailInfo[9].private = true;
  };
  const search = createDeepwardRankedDetail({ secret, matchProofs, lookupDetail: async () => nativeResponse({ update }), run: action });
  const { detail } = await search(request("full"));
  assert.equal(detail.publicInfo, "unrecognized");
  assert.equal(detail.data.visibility, "hidden");
  assert.equal(detail.data.wgBattleDetailInfo[9].nickNameStr, undefined);
  assert.equal(detail.data.wgBattleDetailInfo[9].detailChampionId, 19);
});

test("refreshes expired proof once and refuses ambiguous history as ranked", async () => {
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
  assert.equal((await search(request("preview"))).state, "ready");
  assert.equal(freshLookups, 2);
  assert.equal(detailLookups, 3);
  const replay = rankedResult();
  replay.histories.FLEX.data = replay.histories.SOLO_DUO.data;
  matchProofs.remember(input, replay);
  assert.equal((await search(request("full"))).state, "unavailable");
  assert.equal(detailLookups, 3);
  assert.equal((await search(request("preview", { queueId: 0 }))).state, "ready");
  assert.equal(detailLookups, 4);
});

test("duplicate general responses across all three filters yield one exact general proof per game", async () => {
  const result = rankedResult();
  const matchProofs = createDeepwardRankedMatchProofs();
  const template = result.histories.SOLO_DUO.data[0];
  const ten = Array.from({ length: 10 }, (_, i) => ({ ...template, gameId: i ? "fixture-" + i : input.gameId, private: true }));
  for (const response of [result.profile, ...Object.values(result.histories)]) {
    response.publicInfo = "未知";
    response.data = [...ten, ...ten];
  }
  matchProofs.remember(input, projectRanked(result, input));
  for (const row of ten) {
    const query = { ...input, gameId: row.gameId };
    assert.equal(matchProofs.get(query), null);
    assert.equal(matchProofs.get({ ...query, queueId: 440 }), null);
    assert.equal(matchProofs.get({ ...query, queueId: 0 }).champion, 103);
  }
  let calls = 0;
  const search = createDeepwardRankedDetail({ secret, matchProofs, run: action,
    lookupDetail() { calls += 1; return nativeResponse(); },
  });
  for (const override of [{ queueId: 420 }, { queueId: 440 }, { queueId: 0, gameId: "other" }, { queueId: 0, openId: "other" }]) {
    assert.deepEqual(await search(request("full", override)), { state: "unavailable" });
  }
  assert.equal(calls, 0);
  const resultDetail = await search(request("full", { queueId: 0 }));
  assert.equal(resultDetail.state, "ready");
  assert.equal(resultDetail.detail.data.queueId, 0);
  assert.equal(resultDetail.detail.data.wgBattleDetailInfo.length, 10);
  assert.equal(calls, 1);
});

function alternateRoster({ mode = "full", update = () => {}, queueId = 0, native = true, bound = true,
  openId = "P".repeat(56), proof = true } = {}) {
  const query = { ...input, openId, queueId };
  const matchProofs = createDeepwardRankedMatchProofs();
  const result = rankedResult();
  result.profile.battleInfo.openId = openId;
  if (!queueId) result.profile.data = result.histories.FLEX.data = result.histories.SOLO_DUO.data;
  matchProofs.remember(query, projectRanked(result, query));
  const lookupDetail = () => {
    const response = nativeResponse({
      query, editUrl(url) { if (!bound) url.searchParams.set("gameId", "another"); },
      update({ data }) {
        const roster = data.wgBattleDetailInfo;
        roster.forEach((player, i) => { player.openIdNow = "R".repeat(43) + i; });
        roster[1].nickNameStr = "****";
        update(roster, data);
      },
    });
    return native ? response : { ...response.raw, data: { ...response.raw.data, gameId: input.gameId, queueId } };
  };
  return createDeepwardRankedDetail({ secret, lookupDetail, run: action,
    matchProofs: proof ? matchProofs : undefined })(request(mode, query));
}

test("a native general roster with different provider ID formats requires an exact player and verified card", async () => {
  const full = await alternateRoster();
  assert.equal(full.state, "ready");
  const roster = full.detail.data.wgBattleDetailInfo;
  assert.equal(roster.length, 10);
  assert.equal(roster[0].openIdNow, "P".repeat(56));
  assert.equal(roster[0].nickNameStr, input.riotId);
  assert.equal(roster[1].nickNameStr, undefined);
  assert.ok(roster.slice(1).every(p => p.openIdNow.startsWith("participant-")));
  assert.ok(!JSON.stringify(full).includes("R".repeat(43)));
  const preview = await alternateRoster({ mode: "preview" });
  assert.equal(preview.state, "ready");
  assert.equal(preview.preview.kills, 7);
});

test("one other participant may have a 64-character ID in a verified native general roster", async () => {
  const longId = "Y".repeat(64);
  const update = r => { r[2].openIdNow = longId; };
  const full = await alternateRoster({ update });
  assert.equal(full.state, "ready");
  const roster = full.detail.data.wgBattleDetailInfo;
  assert.equal(new Set(roster.map(p => p.openIdNow)).size, 10);
  assert.equal(roster[0].openIdNow, "P".repeat(56));
  assert.equal(roster[1].nickNameStr, undefined);
  assert.ok(roster[2].openIdNow.startsWith("participant-"));
  assert.ok(!JSON.stringify(full).includes(longId));
  const preview = await alternateRoster({ mode: "preview", update });
  assert.equal(preview.state, "ready");
  assert.equal(preview.preview.kills, 7);
});

test("a matching name alone cannot substitute for conflicting or incomplete match evidence", async () => {
  for (const options of [
    { queueId: 420 }, { native: false }, { bound: false }, { proof: false }, { openId: "P".repeat(44) },
    ...[
      r => { r[0].nickNameStr = "****"; r[0].nickName = input.riotId; },
      r => { r[0].identityVisibility = "private"; },
      r => { r[0].nickNameStr = "River Fixture#XX"; },
      r => { r[1].nickName = input.riotId; },
      r => { r[1].nickNameStr = input.riotId.toUpperCase(); },
      r => { r[0].translateAreaId = 31; },
      (r, data) => { delete r[0].translateAreaId; data.areaId = 1; },
      r => { r[1].openIdNow = "P".repeat(56); },
      r => { r[1].openIdNow = "X".repeat(56); },
      r => { r[1].openIdNow = "X".repeat(63); },
      r => { r[1].openIdNow = "X".repeat(65); },
      r => { r[0].openIdNow = "X".repeat(64); },
      r => { r[1].openIdNow = "X".repeat(64); r[2].openIdNow = "Y".repeat(64); },
      r => { r[0].openIdNow = r[2].openIdNow; },
      r => { r[0].detailChampionId = 99; },
      r => { r[0].scoreInfo = "7/2/7"; },
      (r, data) => { data.teamDetails[0].win = "Fail"; data.teamDetails[1].win = "Win"; },
      (r, data) => { data.teamDetails[0].totalKills++; },
      (r, data) => { data.gameTime = 1400; },
    ].map(update => ({ update })),
  ]) {
    for (const mode of ["preview", "full"]) {
      assert.deepEqual(await alternateRoster({ ...options, mode }), { state: "unavailable" });
      const update = (roster, data) => {
        roster[9].openIdNow = "Z".repeat(64);
        options.update?.(roster, data);
      };
      assert.deepEqual(await alternateRoster({ ...options, mode, update }), { state: "unavailable" });
    }
  }
});

test("only exact multi-game general mirrors lose an implicit ranked scope", () => {
  const proofs = createDeepwardRankedMatchProofs();
  for (const [name, queueId] of [["SOLO_DUO", 420], ["FLEX", 440]]) {
    const rows = rankedResult();
    const first = rows.histories.SOLO_DUO.data[0];
    const second = { ...first, gameId: "second" };
    const single = { ...input, queueId };
    const general = { ...input, queueId: 0 };
    const list = rows.histories[name];
    const other = name === "SOLO_DUO" ? "FLEX" : "SOLO_DUO";
    rows.histories[other] = null;
    const remember = () => proofs.remember(input, projectRanked(rows, input));
    rows.profile.data = [first, second];
    list.data = [second, first, first];
    remember();
    assert.equal(proofs.get(single), null);
    assert.equal(proofs.get(general).queueId, 0);
    rows.histories[other] = { ...rows.profile, data: [] };
    remember();
    assert.equal(proofs.get(general).queueId, 0);
    list.data = [{ ...first, queueId }, second];
    remember();
    assert.equal(proofs.get(single).queueId, queueId);
    assert.equal(proofs.get({ ...general, gameId: "second" }).queueId, 0);
    list.data = [first, first];
    remember();
    assert.equal(proofs.get(single).queueId, queueId);
    rows.profile.data = [first];
    remember();
    assert.equal(proofs.get(single).queueId, queueId);
    rows.profile.data = [first, second];
    list.data = [first, second];
    rows.histories[other].data = [{ ...first, gameId: "third" }];
    remember();
    assert.equal(proofs.get(single).queueId, queueId);
  }
});

test("complementary verified cards must agree on local time without a provider year", () => {
  const proofs = createDeepwardRankedMatchProofs();
  const rows = rankedResult();
  rows.profile.data = [{ gameId: input.gameId, championId: 103, titleTime: "【中单】 1-7 3:09:20" }];
  rows.histories.SOLO_DUO.data = [
    { gameId: input.gameId, scoreInfo: "7/2/6", titleTime: "01-07T03:09" },
    { gameId: input.gameId, isWin: 1, titleTime: "1-07 03:09" },
  ];
  const remember = () => proofs.remember(input, projectRanked(rows, input));
  remember();
  assert.equal(proofs.get(input).champion, 103);
  assert.equal(proofs.get(input).outcome, "win");
  assert.deepEqual(proofs.get(input).kda, { kills: 7, deaths: 2, assists: 6 });
  rows.histories.SOLO_DUO.data[0].titleTime = "01-07 03:10";
  remember();
  assert.equal(proofs.get(input), null);
  rows.histories.SOLO_DUO.data[0].titleTime = "01-08 03:09";
  remember();
  assert.equal(proofs.get(input), null);
  rows.histories.SOLO_DUO.data[0].titleTime = "1-7 3:09";
  rows.histories.SOLO_DUO.data[0].openId = "foreign-id";
  remember();
  assert.equal(proofs.get(input), null);
  proofs.remember(input, rows);
  assert.equal(proofs.get(input), null);
});

test("profile-only games accept the matching native mode and provider queue only", async () => {
  const matchProofs = createDeepwardRankedMatchProofs();
  for (const [providerQueue, gameMode] of [[450, "ARAM"], [420, "CLASSIC"]]) {
    const result = rankedResult();
    result.profile.data = [{ ...result.histories.SOLO_DUO.data[0], queue_id: providerQueue, gameMode }];
    result.histories = { SOLO_DUO: null, FLEX: null };
    matchProofs.remember(input, projectRanked(result, input));
    assert.equal(matchProofs.get(input), null);
    const lookup = (patch) => createDeepwardRankedDetail({ secret, matchProofs, run: action,
      lookupDetail: () => nativeResponse({ update(response) {
        Object.assign(response.data, { queueId: providerQueue, gameMode }, patch);
      } }),
    })(request("full", { queueId: 0 }));
    const { detail } = await lookup({});
    assert.equal(detail.data.gameMode, gameMode);
    assert.equal(detail.data.queueId, 0);
    for (const patch of [{ queueId: 440 }, { gameMode: "WRONG" }, { gameId: "other" }, { areaId: 31 }]) {
      assert.deepEqual(await lookup(patch), { state: "unavailable" });
    }
  }
});

test("contradictory cards yield no proof and a consistent queue needs matching evidence", () => {
  const proofs = createDeepwardRankedMatchProofs();
  const rows = rankedResult();
  const game = rows.histories.SOLO_DUO.data[0];
  rows.histories.SOLO_DUO.data.push({ ...game });
  rows.histories.FLEX.data = [{ ...game }];
  rows.profile.data = [{ ...game, queueId: 420 }];
  proofs.remember(input, projectRanked(rows, input));
  assert.equal(proofs.get(input).queueId, 420);
  for (const patch of [{ queue_id: 440 }, { championId: 12 }, { scoreInfo: "0/1/2" }, { isWin: 2 }, { gameTime: 1 }]) {
    rows.histories.FLEX.data = [{ ...game, ...patch }];
    proofs.remember(input, projectRanked(rows, input));
    for (const queueId of [0, 420, 440]) assert.equal(proofs.get({ ...input, queueId }), null);
  }
  rows.histories.FLEX.data = [{ ...game, queueId: 420 }];
  rows.histories.SOLO_DUO.data = [];
  proofs.remember(input, projectRanked(rows, input));
  assert.equal(proofs.get({ ...input, queueId: 0 }).providerQueue, 420);
  rows.profile.data = [];
  proofs.remember(input, projectRanked(rows, input));
  for (const queueId of [0, 420, 440]) assert.equal(proofs.get({ ...input, queueId }), null);
});

test("a direct general detail cannot contradict its history or run without proof", async () => {
  const proofs = createDeepwardRankedMatchProofs();
  const rows = rankedResult();
  rows.profile.data = [{ ...rows.histories.SOLO_DUO.data[0], queueId: 420 }];
  rows.histories = { SOLO_DUO: null, FLEX: null };
  proofs.remember(input, projectRanked(rows, input));
  const response = makeRankedDetail();
  const search = createDeepwardRankedDetail({ secret, run: action, matchProofs: proofs, lookupDetail: () => response });
  const full = request("full", { queueId: 0 });
  assert.equal((await search(full)).state, "ready");
  response.data.wgBattleDetailInfo[0].detailChampionId = 1;
  assert.equal((await search(full)).state, "unavailable");
  const noProof = createDeepwardRankedDetail({ secret, run: action, lookupDetail: assert.fail });
  assert.equal((await noProof(full)).state, "unavailable");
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
