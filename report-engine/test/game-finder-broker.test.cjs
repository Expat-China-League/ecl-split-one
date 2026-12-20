"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const { createGameFinderBroker } = require("../game-finder-broker.cjs");
const { selectGameFinderCandidates } = require("../backfill-discovery.cjs");
const { createGameFinderBrokerRequestHandler } = require("../game-finder-broker-server.cjs");

const SECRET = "synthetic-broker-secret";
const AUTHORIZATION = `Bearer ${SECRET}`;
const SUBJECT = "account:synthetic-hash";
const query = { riotId: "Synthetic Player#LAB", areaId: 1, targetDate: "2026-11-23", dayWindow: 1 };
const game = { gameId: "private-game-1", title: "Synthetic match", titleTime: "11-23 10:00" };

function providerDetail({ riotId = "Synthetic Player#LAB", areaId = 1, openId = "private-open-id", gameType = "MATCHED_GAME" } = {}) {
  const roles = ["TOP", "JUNGLE", "MID", "ADC", "SUPPORT"];
  return {
    code: 1,
    providerEnvelope: "must-not-leave-broker",
    data: {
      gameType,
      gameMode: "CLASSIC",
      gameTime: 1800,
      wgBattleDetailInfo: Array.from({ length: 10 }, (_, index) => ({
        nickNameStr: index === 0 ? riotId : `Synthetic${index}#LAB`,
        openIdNow: index === 0 ? openId : `other-private-open-id-${index}`,
        translateAreaId: areaId,
        detailChampionId: index % 2 ? 64 : 103,
        teamId: index < 5 ? 100 : 200,
        position: roles[index % 5],
        scoreInfo: `${index + 1}/2/3`,
        scoreInfoNum: 8.5 + index,
        wasMvp: index === 0 ? 1 : 0,
        wasSvp: index === 5 ? 1 : 0,
        win: index < 5 ? "win" : "loss",
        zhuangbei1: 1001 + index,
        zhuangbei2: 2001 + index,
        zhuangbei3: 3001 + index,
        zhuangbei4: 4001 + index,
        zhuangbei5: 5001 + index,
        zhuangbei6: 6001 + index,
        zhuangbei7: 7001 + index,
        echartsMap: { goldEarned: 10_000 + index, totalDamageDealt: 20_000 + index },
        privateProviderField: "must-not-leave-broker",
      })),
      teamDetails: [
        { teamId: 100, win: "win", totalKills: 15, totalDeaths: 10, totalAssists: 15, totalGoldEarned: 50_010, totalTurretsKilled: 8, totalDragonKills: 3, totalBaronKills: 1 },
        { teamId: 200, win: "loss", totalKills: 40, totalDeaths: 10, totalAssists: 15, totalGoldEarned: 50_035, totalTurretsKilled: 3, totalDragonKills: 1, totalBaronKills: 0 },
      ],
    },
  };
}

function providerNon5Detail(teamSize, { riotId = "Synthetic Player#LAB", areaId = 1, openId = "private-open-id" } = {}) {
  const players = Array.from({ length: teamSize * 2 }, (_, index) => {
    const won = index < teamSize;
    return {
      nickNameStr: index === 0 ? riotId : `NonFive${index}#LAB`,
      openIdNow: index === 0 ? openId : `non-five-open-${index}`,
      translateAreaId: areaId,
      detailChampionId: 100 + index,
      teamId: won ? 100 : 200,
      position: "TOP",
      scoreInfo: won ? "5/1/8" : "1/5/2",
      win: won ? "win" : "loss",
      goldEarned: won ? 10_000 : 8_000,
    };
  });
  return {
    code: 1,
    data: {
      gameType: "CUSTOM_GAME",
      gameMode: "CLASSIC",
      wgBattleDetailInfo: players,
      teamDetails: [
        { teamId: 100, win: "win", totalKills: 5 * teamSize, totalDeaths: teamSize, totalAssists: 8 * teamSize, totalGoldEarned: 10_000 * teamSize },
        { teamId: 200, win: "loss", totalKills: teamSize, totalDeaths: 5 * teamSize, totalAssists: 2 * teamSize, totalGoldEarned: 8_000 * teamSize },
      ],
    },
  };
}


function findCustomGames({ riotId, areaId }) {
  const openId = "private-open-id";
  return {
    resolvedRiotId: riotId,
    areaId,
    openId,
    profile: { battleInfo: { nameInfoNew: riotId, openId, areaId } },
    historyCount: 6,
    detailsChecked: 1,
    failedDetails: 0,
    games: [{ game, detail: providerDetail({ riotId, areaId, openId, gameType: "CUSTOM_GAME" }) }],
  };
}

test("game finder returns only bounded custom-game evidence for the verified identity", async () => {
  const search = createGameFinderBroker({ secret: SECRET, findCustomGames });
  const result = await search({
    authorization: AUTHORIZATION,
    subject: SUBJECT,
    body: {
      riotId: "Synthetic Player#LAB",
      areaId: 1,
      targetDate: "2026-11-23",
      dayWindow: 1,
    },
  });

  assert.equal(result.resolvedRiotId, "Synthetic Player#LAB");
  assert.equal(result.historyCount, 6);
  assert.equal(result.detailsChecked, 1);
  assert.equal(result.failedDetails, 0);
  assert.equal(result.games.length, 1);
  assert.equal(result.games[0].game.gameId, "private-game-1");
  assert.equal(result.games[0].detail.data.gameType, "CUSTOM_GAME");
  const searchedPlayer = result.games[0].detail.data.wgBattleDetailInfo[0];
  assert.equal(searchedPlayer.openIdNow, "ecl-searched-player");
  assert.equal(searchedPlayer.scoreInfoNum, 8.5);
  assert.equal(searchedPlayer.wasMvp, 1);
  assert.equal(searchedPlayer.wasSvp, 0);
  assert.deepEqual(
    Array.from({ length: 7 }, (_, index) => searchedPlayer[`zhuangbei${index + 1}`]),
    [1001, 2001, 3001, 4001, 5001, 6001, 7001],
  );
  assert.doesNotMatch(JSON.stringify(result), /private-open-id|must-not-leave-broker/i);
});

test("the broker preserves the selected game and China clock across New Year on both servers", async () => {
  for (const areaId of [1, 31]) {
    const adjacent = { ...game, gameId: "adjacent", titleTime: "01-01 00:01" };
    const history = [adjacent, { ...game, gameId: "old", titleTime: "2026-01-01 00:01" }];
    const search = createGameFinderBroker({
      secret: SECRET,
      findCustomGames(input) {
        const fixture = findCustomGames(input);
        const selected = selectGameFinderCandidates(history, input.targetDate, input.dayWindow);
        return {
          ...fixture, historyCount: history.length, detailsChecked: selected.length,
          games: selected.map(card => ({ game: card, detail: fixture.games[0].detail })),
        };
      },
    });
    const result = await search({
      authorization: AUTHORIZATION, subject: SUBJECT, body: { ...query, areaId, targetDate: "2026-12-31" },
    });
    assert.equal(result.areaId, areaId);
    assert.equal(result.detailsChecked, 1);
    assert.deepEqual(result.games.map(row => row.game), [adjacent]);
    assert.equal(result.games[0].detail.data.rosterShape, "5v5");
  }
});

test("game finder retains complete non-ranked 3v3 and 4v4 evidence", async () => {
  for (const teamSize of [3, 4]) {
    const search = createGameFinderBroker({
      secret: SECRET,
      findCustomGames: (input) => ({
        ...findCustomGames(input),
        games: [{ game, detail: providerNon5Detail(teamSize, input) }],
      }),
    });
    const result = await search({ authorization: AUTHORIZATION, subject: SUBJECT, body: query });
    assert.equal(result.games.length, 1);
    assert.equal(result.games[0].detail.data.rosterShape, `${teamSize}v${teamSize}`);
    assert.equal(result.games[0].detail.data.rankedInhouseEligible, false);
  }
});

test("finder rejects ambiguous searches and mismatches in the provider account or match", async () => {
  const input = { authorization: AUTHORIZATION, subject: SUBJECT, body: query };
  const search = createGameFinderBroker({ secret: SECRET, findCustomGames });
  for (const [patch, code] of [
    [{ riotId: "Synthetic" }, "invalid_identity"],
    [{ areaId: 8 }, "invalid_server"],
    [{ targetDate: "2026-02-30" }, "invalid_date"],
    [{ dayWindow: 2 }, "invalid_date_window"],
  ]) {
    await assert.rejects(search({ ...input, body: { ...query, ...patch } }), { code });
  }
  for (const provider of [
    (q) => findCustomGames({ ...q, areaId: 3 }),
    (q) => ({ ...findCustomGames(q), openId: "wrong" }),
    (q) => ({ ...findCustomGames(q), games: [{ game, detail: providerDetail({ openId: "wrong" }) }] }),
  ]) {
    const verify = createGameFinderBroker({ secret: SECRET, findCustomGames: provider });
    await assert.rejects(verify(input), { code: "identity_mismatch" });
  }
});

test("only Game Finder HTTP searches reach the provider, subject to auth, gate and per-caller limits", async (t) => {
  let enabled = false;
  let calls = 0;
  let time = 100;
  const server = http.createServer(createGameFinderBrokerRequestHandler({
    secret: SECRET,
    isEnabled: () => enabled,
    now: () => time,
    findCustomGames(query) { calls++; return findCustomGames(query); },
  }));
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  function post(pathname, authorization = AUTHORIZATION, subject = SUBJECT) {
    return fetch(`http://127.0.0.1:${server.address().port}${pathname}`, {
      method: "POST",
      headers: { authorization, "x-ecl-subject": subject, "content-type": "application/json" },
      body: JSON.stringify(query),
    });
  }

  const finder = "/game-finder/search";
  assert.equal((await post(finder)).status, 503);
  enabled = true;
  assert.equal((await post(finder, "Bearer wrong")).status, 401);
  assert.equal((await post(finder, AUTHORIZATION, "")).status, 401);
  for (const operation of ["lookup", "profile", "history", "snapshot-history", "detail", "detail-reference"]) {
    assert.equal((await post("/china-stats/" + operation)).status, 404);
  }
  assert.equal(calls, 0);
  for (let i = 0; i < 3; i++) {
    const response = await post(finder);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
    assert.equal((await response.json()).games.length, 1);
  }
  const limited = await post(finder);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  assert.equal((await post(finder, AUTHORIZATION, "other:viewer")).status, 200);
  time += 60_000;
  assert.equal((await post(finder)).status, 200);
  assert.equal(calls, 5);
});
