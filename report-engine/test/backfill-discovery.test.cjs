"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  candidatesCsv,
  classifyCandidate,
  customGameEvidence,
  findExcludedGame,
  mergeDetailVariants,
  normalizeDiscoveryPlayers,
  parseLzyumiGameTime,
  selectGameFinderCandidates,
} = require("../backfill-discovery.cjs");

test("merges complementary provider detail variants without duplicating players", () => {
  const player = (index) => ({
    nickNameStr: `Player ${index}#ECL`,
    openIdNow: `open-${index}`,
    teamId: index <= 5 ? "100" : "200",
    win: index <= 5 ? "1" : "0",
    scoreInfo: "1/2/3",
  });
  const left = { code: 1, data: { gameType: "CUSTOM_GAME", wgBattleDetailInfo: [1, 2, 3, 4, 5, 6].map(player) } };
  const right = { code: 1, data: { gameType: "CUSTOM_GAME", wgBattleDetailInfo: [5, 6, 7, 8, 9, 10].map(player) } };
  const merged = mergeDetailVariants([left, right]);
  assert.equal(merged.participantCount, 10);
  assert.deepEqual(merged.variantCounts, [6, 6]);
  assert.equal(merged.detail.data.wgBattleDetailInfo.length, 10);
});

test("rejects conflicting recovery detail variants", () => {
  const first = { code: 1, data: { wgBattleDetailInfo: [{ nickNameStr: "Player#ECL", openIdNow: "open", teamId: "100", win: "1", scoreInfo: "1/2/3" }] } };
  const second = { code: 1, data: { wgBattleDetailInfo: [{ nickNameStr: "Player#ECL", openIdNow: "open", teamId: "200", win: "1", scoreInfo: "1/2/3" }] } };
  assert.throws(() => mergeDetailVariants([first, second]), /disagree/);
});

const knownPlayers = Array.from({ length: 10 }, (_, index) => ({
  displayName: `Player ${index + 1}`,
  riotName: `Player ${index + 1}`,
  riotTag: "ECL",
  chinaServerId: 1,
  openId: "",
}));

function completeDetail(teamSize) {
  const players = knownPlayers.slice(0, teamSize * 2).map((player, index) => {
    const won = index < teamSize;
    return {
      nickNameStr: `${player.riotName}#${player.riotTag}`,
      openIdNow: `open-${index}`,
      teamId: won ? "100" : "200",
      win: won ? "1" : "0",
      scoreInfo: won ? "5/1/8" : "1/5/2",
      goldEarned: won ? 10_000 : 8_000,
    };
  });
  return {
    data: {
      gameType: "CUSTOM_GAME",
      gameMode: "CLASSIC",
      wgBattleDetailInfo: players,
      teamDetails: [
        { teamId: "100", win: "1", totalKills: 5 * teamSize, totalDeaths: teamSize, totalAssists: 8 * teamSize, totalGoldEarned: 10_000 * teamSize },
        { teamId: "200", win: "0", totalKills: teamSize, totalDeaths: 5 * teamSize, totalAssists: 2 * teamSize, totalGoldEarned: 8_000 * teamSize },
      ],
    },
  };
}

test("normalizes string and object player entries and removes duplicates", () => {
  assert.deepEqual(normalizeDiscoveryPlayers([
    "Kasper#82130",
    { riotId: "Kasper#82130" },
    { riotName: "Another", riotTag: "CN1", areaId: 14 },
  ]), [
    { displayName: "Kasper#82130", riotName: "Kasper", riotTag: "82130", openId: "", chinaServerId: 1 },
    { displayName: "Another#CN1", riotName: "Another", riotTag: "CN1", openId: "", chinaServerId: 14 },
  ]);
});

test("parses Lzyumi China timestamps into UTC", () => {
  assert.equal(
    parseLzyumiGameTime({ titleTime: "11-05 19:03:45" }, new Date("2026-10-18T00:00:00Z")).toISOString(),
    "2026-11-05T11:03:45.000Z",
  );
});

test("game finder prioritizes labelled rows inside the bounded China-date window", () => {
  const selected = selectGameFinderCandidates([
    { gameId: "ranked", title: "Ranked", titleTime: "11-23 22:00:00" },
    { gameId: "custom", title: "\u65b0\u6a21\u5f0f", titleTime: "11-23 19:00:00" },
    { gameId: "outside", title: "\u65b0\u6a21\u5f0f", titleTime: "11-27 19:00:00" },
  ], "2026-11-23", 1, 2);

  assert.deepEqual(selected.map((game) => game.gameId), ["custom", "ranked"]);
});

test("game finder keeps the original cards on both sides of the year boundary in China time", () => {
  const before = Object.freeze({ gameId: "before", titleTime: "12-31 23:59:59" });
  const after = Object.freeze({ gameId: "after", titleTime: "01-01 00:00" });
  const games = [
    before, after,
    { gameId: "older", titleTime: "2025-12-31 23:59:59" },
    { gameId: "later", titleTime: "2028-01-01 00:00" },
    { gameId: "wrong-year", titleTime: "01-01 00:00", title: "2026-01-01 00:00" },
    { gameId: "invalid-day", titleTime: "12-32 00:00" },
    { gameId: "invalid-clock", titleTime: "12-31 24:00" },
    { gameId: "invalid-month", titleTime: "00-31 12:00" },
  ];
  for (const date of ["2026-12-31", "2027-01-01"]) {
    const selected = selectGameFinderCandidates(games, date, 1);
    assert.deepEqual(selected, [after, before]);
    assert.equal(selected[0], after);
    assert.equal(selected[1], before);
    assert.deepEqual(selectGameFinderCandidates(games, date, 0), [date === "2026-12-31" ? before : after]);
  }
});

test("game finder checks explicit years, leap days and clock fields before spending its detail budget", () => {
  const leap = { gameId: "leap", title: "2024-02-29 12:30" };
  const partial = { gameId: "partial", titleTime: "2-29 9:05:01" };
  const invalid = ["2023-02-29 12:30", "02-30 12:30", "02-29 23:60", "02-29 23:59:60", "02-29 23:59:001"];
  const games = [partial, leap, ...invalid.map((titleTime, i) => ({ titleTime, gameId: "bad-" + i }))];
  assert.deepEqual(selectGameFinderCandidates(games, "2024-03-01", 1), [leap, partial]);
  assert.deepEqual(selectGameFinderCandidates(games, "2023-03-01", 1), []);
  assert.deepEqual(selectGameFinderCandidates(games, "2023-02-29", 1), []);

  const candidates = Array.from({ length: 14 }, (_, i) => ({
    gameId: "match-" + i, titleTime: "01-03 23:" + String(i).padStart(2, "0"),
  }));
  candidates.push({ gameId: "outside", titleTime: "01-04 00:00" });
  const selected = selectGameFinderCandidates(candidates, "2026-12-31", 3, 99);
  assert.deepEqual(selected, candidates.slice(2, 14).reverse());
});

test("classifies an exact labelled custom roster as high confidence", () => {
  const detail = completeDetail(5);
  detail.data.mapId = 11;
  detail.data.endOfGameResult = "GameComplete";
  const candidate = classifyCandidate({
    game: { gameId: "11442067974", title: "\u65b0\u6a21\u5f0f", titleTime: "11-05 19:03:45" },
    detail,
    knownPlayers,
    since: new Date("2026-10-18T00:00:00Z"),
    until: new Date("2026-11-06T15:59:59Z"),
    knownGameIds: new Set(["11442067974"]),
  });
  assert.equal(candidate.reviewStatus, "HIGH_CONFIDENCE");
  assert.equal(candidate.rosterMatchCount, 10);
  assert.equal(candidate.knownGameId, true);
  assert.match(candidatesCsv([candidate]), /11442067974/);
});

test("classifies complete 3v3 and 4v4 evidence as explicit non-5v5 exclusions", () => {
  for (const teamSize of [3, 4]) {
    const candidate = classifyCandidate({
      game: { gameId: `non5-${teamSize}`, title: "\u65b0\u6a21\u5f0f", titleTime: "11-05 19:03:45" },
      detail: completeDetail(teamSize),
      knownPlayers,
      since: new Date("2026-10-18T00:00:00Z"),
      until: new Date("2026-11-06T15:59:59Z"),
    });
    assert.equal(candidate.reviewStatus, "EXCLUDE_NON_5V5");
    assert.equal(candidate.rosterShape, `${teamSize}v${teamSize}`);
    assert.match(candidate.reasons.join(" "), /ranked ECL inhouses require 5v5/);
  }
});

test("does not treat an explicitly matched game as custom from its localized title", () => {
  const evidence = customGameEvidence(
    { title: "\u65b0\u6a21\u5f0f" },
    { data: { gameType: "MATCHED_GAME", gameMode: "SWIFTPLAY" } },
  );

  assert.equal(evidence.explicitNonCustom, true);
  assert.equal(evidence.lzyumiLabel, true);
  assert.equal(evidence.isCustomCandidate, false);
});

test("excludes a tournament match before ranked inhouse classification", () => {
  const game = {
    gameId: "provider-tournament-id",
    title: "\u65b0\u6a21\u5f0f - \u7528\u65f641\u520615\u79d2",
    titleTime: "10-27 20:38:41",
  };
  const excludedGames = [{
    competition: "ECL Split II",
    matchCode: "RR05",
    playedAt: "2026-10-27T12:38:41.000Z",
    durationSeconds: 2475,
    reason: "Tournament match",
  }];
  const detail = {
    data: {
      gameType: "CUSTOM_GAME",
      wgBattleDetailInfo: knownPlayers.map((player) => ({ nickNameStr: `${player.riotName}#${player.riotTag}` })),
    },
  };

  assert.ok(findExcludedGame(game, new Date("2026-10-27T12:38:41.000Z"), excludedGames));
  const candidate = classifyCandidate({
    game,
    detail,
    knownPlayers,
    since: new Date("2026-10-18T00:00:00Z"),
    until: new Date("2026-11-06T15:59:59Z"),
    excludedGames,
  });
  assert.equal(candidate.reviewStatus, "EXCLUDE_TOURNAMENT");
  assert.equal(candidate.excludedCompetition, "ECL Split II");
  assert.equal(candidate.excludedMatchCode, "RR05");
});

