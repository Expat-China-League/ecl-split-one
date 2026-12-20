import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { NextRequest } from "next/server";
import { middleware } from "../middleware";
import {
  evaluateFinderCandidate,
  parseFinderGameTime,
  selectFinderHistoryCandidates,
  verifyFinderIdentity,
} from "../lib/lzyumi-custom-game-finder";

test("verified lookup accepts a bare-name response only for the exact full Riot identity and server", () => {
  const identity = verifyFinderIdentity({
    battleInfo: { nameInfoNew: "Peter#43636", openId: "private-open-id", areaId: 1 },
    data: [{ gameId: "game-1", titleTime: "11-12 20:00:00" }],
  }, "Peter#43636", 1);
  assert.equal(identity.resolvedRiotId, "Peter#43636");
  assert.equal(identity.history.length, 1);
  assert.throws(() => verifyFinderIdentity({
    battleInfo: { nameInfoNew: "Peter#OTHER", openId: "private-open-id", areaId: 1 },
    data: [],
  }, "Peter#43636", 1), /exact Riot ID/);
  assert.throws(() => verifyFinderIdentity({
    battleInfo: { nameInfoNew: "Peter#43636", openId: "private-open-id", areaId: 14 },
    data: [],
  }, "Peter#43636", 1), /selected China server/);
});

test("history timestamps use China time and candidate selection is bounded and deterministic", () => {
  const parsed = parseFinderGameTime({ gameId: "a", titleTime: "11-12 20:03:45" }, "2026-11-12");
  assert.equal(parsed?.playedAt.toISOString(), "2026-11-12T12:03:45.000Z");
  assert.equal(parseFinderGameTime({ gameId: "bad", titleTime: "13-42 29:99:99" }, "2026-11-12"), null);
  const selected = selectFinderHistoryCandidates([
    { gameId: "ranked", titleTime: "11-12 22:00:00", title: "Ranked" },
    { gameId: "custom", titleTime: "11-12 19:00:00", title: "\u65b0\u6a21\u5f0f" },
    { gameId: "custom", titleTime: "11-12 19:00:00", title: "duplicate" },
    { gameId: "outside", titleTime: "11-15 19:00:00", title: "\u65b0\u6a21\u5f0f" },
  ], "2026-11-12", 1, 2);
  assert.deepEqual(selected.map(entry => entry.game.gameId), ["custom", "ranked"]);
});

test("the finder scores adjacent China dates across New Year without shifting explicit years", () => {
  for (const [targetDate, titleTime, chinaDate, utc] of [
    ["2026-12-31", "01-01 00:01", "2027-01-01", "2026-12-31T16:01:00.000Z"],
    ["2027-01-01", "12-31 23:59:59", "2026-12-31", "2026-12-31T15:59:59.000Z"],
    ["2024-03-01", "02-29 08:15", "2024-02-29", "2024-02-29T00:15:00.000Z"],
  ]) {
    const game = { gameId: "adjacent", titleTime };
    const selected = selectFinderHistoryCandidates([game], targetDate, 1);
    assert.equal(selected.length, 1);
    assert.equal(selected[0].game, game);
    assert.equal(selected[0].time.chinaDate, chinaDate);
    assert.equal(selected[0].time.dayDistance, 1);
    assert.equal(selected[0].time.playedAt.toISOString(), utc);
    assert.deepEqual(selectFinderHistoryCandidates([game], targetDate, 0), []);
  }
  const explicit = { gameId: "old", titleTime: "01-01 00:01", title: "2026-01-01 00:01" };
  assert.deepEqual(selectFinderHistoryCandidates([explicit], "2026-12-31", 1), []);
  for (const titleTime of ["02-29 12:00", "2023-02-29 12:00", "12-31 24:00", "01-01 00:00:001"]) {
    assert.equal(parseFinderGameTime({ gameId: "invalid", titleTime }, "2023-03-01"), null);
  }
});

test("detail confirmation requires a custom game and the verified openId player", () => {
  const players = [
    { nickNameStr: "Peter#43636", openIdNow: "private-open-id", detailChampionId: 126, teamId: 100, position: "TOP", scoreInfo: "5/2/7" },
    { nickNameStr: "Flan#55511", openIdNow: "other-id", detailChampionId: 54, teamId: 200, position: "TOP", scoreInfo: "1/4/3" },
    ...Array.from({ length: 8 }, (_, index) => ({ nickNameStr: `Player${index}#ECL`, openIdNow: `id-${index}`, detailChampionId: index + 1, teamId: index < 4 ? 100 : 200 })),
  ];
  const detail = {
    data: {
      gameType: "CUSTOM_GAME",
      gameMode: "CLASSIC",
      mapId: 11,
      rosterShape: "5v5",
      rankedInhouseEligible: true,
      wgBattleDetailInfo: players,
      teamDetails: [{ teamId: 100 }, { teamId: 200 }],
    },
  };
  const result = evaluateFinderCandidate({
    game: { gameId: "provider-game", title: "\u65b0\u6a21\u5f0f - \u7528\u65f630\u520615\u79d2", titleTime: "11-12 20:03:45" },
    detail,
    targetDate: "2026-11-12",
    primaryRiotId: "Peter#43636",
    primaryOpenId: "private-open-id",
    primaryChampion: "Jayce",
    opponentRiotId: "Flan#55511",
    opponentChampion: "Malphite",
    championNames: new Map([["126", "Jayce"], ["54", "Malphite"]]),
  });
  assert.ok(result);
  assert.equal(result.gameType, "CUSTOM_GAME");
  assert.equal(result.rosterShape, "5v5");
  assert.equal(result.rankedInhouseEligible, true);
  assert.equal(result.exclusionReason, null);
  assert.equal(result.durationSeconds, 1815);
  assert.deepEqual(result.clues, {
    localizedCustomLabel: true,
    primaryChampion: true,
    opponentFound: true,
    opponentOnOtherTeam: true,
    opponentChampion: true,
  });
  assert.equal(JSON.stringify(result).includes("private-open-id"), false);
  assert.equal(evaluateFinderCandidate({
    game: { gameId: "matched", titleTime: "11-12 20:03:45" },
    detail: { ...detail, data: { ...detail.data, gameType: "MATCHED_GAME" } },
    targetDate: "2026-11-12",
    primaryRiotId: "Peter#43636",
    primaryOpenId: "private-open-id",
  }), null);
  assert.equal(evaluateFinderCandidate({
    game: { gameId: "wrong-identity", titleTime: "11-12 20:03:45" },
    detail,
    targetDate: "2026-11-12",
    primaryRiotId: "Peter#43636",
    primaryOpenId: "different-open-id",
  }), null);
});

test("finder labels complete 3v3 and 4v4 evidence as visible but not ranked-import eligible", () => {
  for (const teamSize of [3, 4] as const) {
    const players = Array.from({ length: teamSize * 2 }, (_, index) => ({
      nickNameStr: index === 0 ? "Peter#43636" : `Player${index}#ECL`,
      openIdNow: index === 0 ? "ecl-searched-player" : "",
      detailChampionId: index + 1,
      teamId: index < teamSize ? 100 : 200,
      win: index < teamSize ? "win" : "loss",
    }));
    const result = evaluateFinderCandidate({
      game: { gameId: `non5-${teamSize}`, title: "\u65b0\u6a21\u5f0f", titleTime: "11-12 20:03:45" },
      detail: {
        data: {
          gameType: "CUSTOM_GAME",
          rosterShape: `${teamSize}v${teamSize}`,
          rankedInhouseEligible: false,
          wgBattleDetailInfo: players,
          teamDetails: [{ teamId: 100 }, { teamId: 200 }],
        },
      },
      targetDate: "2026-11-12",
      primaryRiotId: "Peter#43636",
      primaryOpenId: "ecl-searched-player",
    });
    assert.ok(result);
    assert.equal(result.rosterShape, `${teamSize}v${teamSize}`);
    assert.equal(result.rankedInhouseEligible, false);
    assert.match(result.exclusionReason ?? "", /ranked ECL inhouses require a standard 5v5 roster/);
  }
});

test("admin finder stays on the read-only authenticated broker flow", async () => {
  const source = await readFile("app/(public)/admin/game-finder/CustomGameFinderClient.tsx", "utf8");
  assert.match(source, /adminFetch\(searchEndpoint/);
  assert.match(source, /method:\s*["']POST["']/);
  assert.match(source, /ecl-searched-player/);
  assert.doesNotMatch(source, /\/api\/lzyumi-sign|fetchLzyumiBrowserResponse|signedUrl/);
  assert.doesNotMatch(source, /report-match|publishSemifinals|prisma/);
});

test("custom-game finder keeps production admin protection and a preview-only verification surface", async () => {
  const [adminPage, previewPage, previewRoute, sharedRoute, legacyPage, hubShell, hubScaffold, middlewareSource] = await Promise.all([
    readFile("app/(public)/admin/game-finder/page.tsx", "utf8"),
    readFile("app/(public)/preview/game-finder/page.tsx", "utf8"),
    readFile("app/api/preview/game-finder/search/route.ts", "utf8"),
    readFile("lib/game-finder-route.ts", "utf8"),
    readFile("app/(hub)/hub/search-engine/page.tsx", "utf8"),
    readFile("app/(hub)/hub/_components/HubShell.tsx", "utf8"),
    readFile("app/(hub)/hub/_components/HubScaffold.tsx", "utf8"),
    readFile("middleware.ts", "utf8"),
  ]);

  assert.match(adminPage, /GameFinderPageContent/);
  assert.match(adminPage, /\/api\/admin\/game-finder\/search/);
  assert.match(previewPage, /process\.env\.VERCEL_ENV !== "preview"/);
  assert.match(previewPage, /notFound\(\)/);
  assert.match(previewPage, /GameFinderPageContent/);
  assert.match(previewPage, /index:\s*false/);
  assert.match(previewPage, /\/api\/preview\/game-finder\/search/);
  assert.match(previewRoute, /process\.env\.VERCEL_ENV !== "preview"/);
  assert.match(previewRoute, /status:\s*404/);
  assert.match(sharedRoute, /import "server-only"/);
  assert.match(sharedRoute, /searchCustomGamesThroughBroker/);
  assert.match(sharedRoute, /Cache-Control[\s\S]*no-store/);
  assert.doesNotMatch(sharedRoute, /create\(|update\(|delete\(|upsert\(|\/api\/lzyumi-sign/);
  assert.match(legacyPage, /redirect\("\/admin\/game-finder"\)/);
  assert.doesNotMatch(hubShell, /Game Finder|\/hub\/search-engine/);
  assert.doesNotMatch(hubScaffold, /Search Engine|\/hub\/search-engine/);
  assert.match(middlewareSource, /"\/admin\/:path\*"/);
  assert.doesNotMatch(middlewareSource, /preview\/game-finder/);
});

test("admin game finder redirects an unauthenticated request to admin login", async () => {
  const response = await middleware(new NextRequest("https://eclchina.lol/admin/game-finder"));
  const location = response.headers.get("location");

  assert.equal(response.status, 307);
  assert.ok(location);
  const loginUrl = new URL(location);
  assert.equal(loginUrl.pathname, "/admin/login");
  assert.equal(loginUrl.searchParams.get("next"), "/admin/game-finder");
});
