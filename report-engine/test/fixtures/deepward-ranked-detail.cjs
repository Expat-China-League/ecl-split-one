"use strict";

function makeRankedDetail({
  riotId = "River Fixture#DW",
  areaId = 1,
  openId = "fixture-subject",
  gameId = "fixture-ranked",
  queueId = 420,
} = {}) {
  const players = Array.from({ length: 10 }, (_, index) => ({
    openIdNow: index === 0 ? openId : "fixture-foreign-" + index,
    nickNameStr: index === 0 ? riotId : "Fixture Roster " + index + "#EUW",
    translateAreaId: areaId,
    teamId: index < 5 ? 100 : 200,
    win: index < 5 ? "win" : "loss",
    detailChampionId: index === 0 ? 103 : index + 10,
    position: ["MID", "TOP", "JUNGLE", "BOTTOM", "SUPPORT"][index % 5],
    scoreInfo: "7/2/6",
    goldEarned: 13100,
    totalDamageDealt: 31460,
    zhuangbei1: "6655",
    zhuangbei2: 3020,
    zhuangbei3: 3157,
    zhuangbei7: 3340,
    ...(index === 1 ? { identityVisibility: "public" } : {}),
    internalMetadata: "redact-participant-metadata",
  }));
  return {
    code: 1,
    publicInfo: "公开",
    internalMetadata: "redact-envelope-metadata",
    data: {
      gameId,
      queueId,
      gameType: "MATCHED_GAME",
      gameMode: "CLASSIC",
      gameCreation: "2026-12-10T09:30:00Z",
      gameTime: 1637,
      teamDetails: [100, 200].map((teamId) => ({
        teamId,
        win: teamId === 100 ? "win" : "loss",
        totalKills: 35,
        totalDeaths: 10,
        totalAssists: 30,
        totalGoldEarned: 65500,
      })),
      wgBattleDetailInfo: players,
    },
  };
}

module.exports = { makeRankedDetail };
