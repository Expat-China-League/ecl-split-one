import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  accountPlayerProfileSelect,
  accountSettingsProfileSelect,
  createPublicRiotIdResolver,
  displayLzyumiRankedGames,
  publicRiotId,
  toPlayerProfileDto,
  toPublicPlayerProfileDto,
  toSettingsProfileDto,
} from "../lib/account-profile-dto";
import { LZYUMI_SNAPSHOT_VERSION } from "../lib/lzyumi-snapshot";

const fetchedAt = "2026-11-12T00:00:00.000Z";

test("profile DTO keeps only rendered snapshot fields and excludes provider identity evidence", () => {
  const source = {
    id: "synthetic-profile",
    displayName: "Synthetic Player",
    riotName: "Synthetic",
    riotTag: "1234",
    chinaServerId: 1,
    chinaServerName: "Ionia",
    primaryRole: "MID",
    secondaryRole: "SUP",
    currentRank: "Gold I",
    nationality: "CN",
    timezone: "Asia/Shanghai",
    bio: "Test profile",
    avatarStyle: "crest",
    avatarUrl: "",
    bannerUrl: "",
    dashboardTheme: "crimson",
    championPool: { main: ["1"], learning: ["2"], ignored: "private" },
    privacySettings: { showWechat: false, showEmail: false, showRiotId: true },
    verificationStatus: "VERIFIED",
    accountStatus: "ACTIVE",
    lzyumiLastLookupAt: new Date(fetchedAt),
    lzyumiRawProfile: {
      _eclSnapshotVersion: LZYUMI_SNAPSHOT_VERSION,
      _eclFetchedAt: fetchedAt,
      battleInfo: {
        openId: "must-not-leave-server",
        mapOneInfoList: [{ type: "Solo", tier: "Gold I", winPoint: 32, secret: "drop" }],
      },
      data: [{ championId: 1, isWin: 1, providerInternal: "drop" }],
      rawProviderEnvelope: "drop",
    },
    lzyumiRecentStat: {
      _eclSnapshotVersion: LZYUMI_SNAPSHOT_VERSION,
      _eclFetchedAt: fetchedAt,
      data: { recentState: { kda: 4.2, common_use_champions: [{ key: 1, value: 3 }] } },
      privateRecentPayload: "drop",
    },
    lzyumiRankedGames: {
      _eclSnapshotVersion: LZYUMI_SNAPSHOT_VERSION,
      _eclFetchedAt: fetchedAt,
      soloGames: [{ championId: 1, isWin: 1, providerInternal: "drop" }],
      flexGames: [],
    },
    kookVerifications: [{ code: "ECL-SYNTHETIC", status: "PENDING", expiresAt: fetchedAt }],
    openId: "must-not-leave-server",
    email: "private@example.invalid",
  };

  const dto = toPlayerProfileDto(source);
  const serialized = JSON.stringify(dto);
  assert.equal(dto.kookVerifications?.[0].code, "ECL-SYNTHETIC");
  for (const privacy of [false, true]) {
    const publicDto = toPublicPlayerProfileDto(source, privacy);
    assert.ok(!("kookVerifications" in publicDto));
    assert.doesNotMatch(JSON.stringify(publicDto), /ECL-SYNTHETIC/);
  }

  assert.equal(dto.currentRank, "Gold I");
  assert.equal(dto.lzyumiLastLookupAt, fetchedAt);
  assert.doesNotMatch(serialized, /must-not-leave-server|private@example|rawProviderEnvelope|providerInternal|privateRecentPayload|secret/);
  assert.deepEqual(JSON.parse(JSON.stringify(dto.lzyumiRawProfile)), {
    _eclSnapshotVersion: LZYUMI_SNAPSHOT_VERSION,
    _eclFetchedAt: fetchedAt,
    data: [{ championId: 1, isWin: 1 }],
    battleInfo: {
      mapOneInfoList: [{ type: "Solo", tier: "Gold I", winPoint: 32 }],
    },
  });
});

test("ranked match projections include only the player's saved KDA and named item slots", () => {
  const saved = {
    gameId: "private-match-id",
    championId: 29,
    rankedDetail: {
      kda: "5/2/7",
      itemIds: ["1001", null, "1001", "999999", null, null, "3364"],
      openId: "private-player-id",
      otherRoster: [{ kda: "0/3/0" }],
    },
  };
  const dto = displayLzyumiRankedGames({
    soloGames: [saved, { championId: 1 }],
    flexGames: [{ championId: 57, rankedDetail: { kda: "0/0/0" } }],
  });

  assert.deepEqual(dto?.soloGames[0].items?.map((item) => item?.id ?? null), saved.rankedDetail.itemIds);
  assert.equal(dto?.soloGames[0].items?.[0]?.name, "Boots");
  assert.equal(dto?.soloGames[0].items?.[3]?.name, "Item 999999");
  assert.equal(dto?.soloGames[0].kda, "5/2/7");
  assert.equal(dto?.flexGames[0].kda, "0/0/0");
  assert.equal(dto?.flexGames[0].items, undefined);
  assert.equal(dto?.soloGames[1].kda, undefined);
  assert.equal(dto?.soloGames[1].items, undefined);
  assert.doesNotMatch(JSON.stringify(dto), /gameId|openId|private-|otherRoster|itemIds/);
});

test("settings DTO and database projection exclude raw provider snapshots and openId", () => {
  assert.equal("openId" in accountSettingsProfileSelect, false);
  assert.equal("lzyumiRawProfile" in accountSettingsProfileSelect, false);
  assert.equal("lzyumiRecentStat" in accountSettingsProfileSelect, false);
  assert.equal("lzyumiRankedGames" in accountSettingsProfileSelect, false);
  assert.equal("openId" in accountPlayerProfileSelect, false);

  const source = {
    id: "synthetic-profile",
    displayName: "Synthetic Player",
    riotName: "Synthetic",
    riotTag: "1234",
    chinaServerId: 1,
    chinaServerName: "Ionia",
    kookUsername: "synthetic",
    kookId: "synthetic-kook-id",
    wechatId: "synthetic-wechat",
    primaryRole: "MID",
    secondaryRole: "SUP",
    nationality: "CN",
    timezone: "Asia/Shanghai",
    bio: "Test profile",
    avatarStyle: "crest",
    avatarUrl: "",
    bannerUrl: "",
    dashboardTheme: "crimson",
    championPool: { main: ["1"], learning: [] },
    privacySettings: { showWechat: false, showEmail: false, showRiotId: true },
    verificationStatus: "VERIFIED",
    accountStatus: "ACTIVE",
    kookVerifications: [],
    openId: "must-not-leave-server",
    lzyumiRawProfile: { private: true },
  };

  const serialized = JSON.stringify(toSettingsProfileDto(source));
  assert.doesNotMatch(serialized, /must-not-leave-server|lzyumi|private/);
});

test("public profile projection removes a hidden Riot ID before client serialization", () => {
  const source = {
    id: "private-riot-profile",
    displayName: "Private Player",
    riotName: "Must Not Leak",
    riotTag: "PRIVATE",
    chinaServerId: 1,
    chinaServerName: "Ionia",
    primaryRole: "MID",
    secondaryRole: null,
    currentRank: null,
    nationality: null,
    timezone: null,
    bio: null,
    avatarStyle: null,
    avatarUrl: null,
    bannerUrl: null,
    dashboardTheme: null,
    championPool: null,
    privacySettings: { showRiotId: false },
    verificationStatus: "VERIFIED",
    accountStatus: "ACTIVE",
    lzyumiLastLookupAt: null,
    lzyumiRawProfile: null,
    lzyumiRecentStat: null,
    lzyumiRankedGames: null,
  };

  const dto = toPublicPlayerProfileDto(source, true);

  assert.equal(dto.riotName, "");
  assert.equal(dto.riotTag, "");
  assert.equal(dto.privacySettings.showRiotId, false);
  assert.doesNotMatch(JSON.stringify(dto), /Must Not Leak|PRIVATE/);
  assert.equal(publicRiotId(source, true), null);
  assert.equal(publicRiotId(source, false), "Must Not Leak#PRIVATE");
  assert.equal(publicRiotId({ ...source, privacySettings: { showRiotId: true } }, true), "Must Not Leak#PRIVATE");
  assert.equal(toPublicPlayerProfileDto(source, false).riotName, "Must Not Leak");
});

test("public ladder Riot IDs honor every matching profile privacy choice", () => {
  const profiles = [
    {
      riotName: "Visible Player",
      riotTag: "ECL",
      privacySettings: { showRiotId: true },
    },
    {
      riotName: "Duplicate Player",
      riotTag: "ECL",
      privacySettings: { showRiotId: true },
    },
    {
      riotName: " duplicateplayer ",
      riotTag: "#ecl",
      privacySettings: { showRiotId: false },
    },
  ];
  const resolvePublicRiotId = createPublicRiotIdResolver(profiles, true);
  const resolveWithoutPrivacy = createPublicRiotIdResolver(profiles, false);

  assert.equal(resolvePublicRiotId({ riotName: "Visible Player", riotTag: "ECL" }), "Visible Player#ECL");
  assert.equal(resolvePublicRiotId({ riotName: "DUPLICATE PLAYER", riotTag: "ecl" }), null);
  assert.equal(resolvePublicRiotId({ riotName: "Legacy Player", riotTag: "CN1" }), "Legacy Player#CN1");
  assert.equal(resolvePublicRiotId({ riotName: "", riotTag: "CN1" }), null);
  assert.equal(resolveWithoutPrivacy({ riotName: "DUPLICATE PLAYER", riotTag: "ecl" }), "DUPLICATE PLAYER#ecl");
});

test("profile radar starts ResponsiveContainer with valid dimensions", async () => {
  const source = await readFile("components/account/ProfilePerformanceRadar.tsx", "utf8");
  assert.match(source, /initialDimension=\{\{ width: 320, height: 224 \}\}/);
  assert.match(source, /minWidth=\{1\}/);
  assert.match(source, /minHeight=\{224\}/);

  const profile = await readFile("components/account/PlayerProfileView.tsx", "utf8");
  assert.match(profile, /dynamic\([\s\S]*import\("\.\/ProfilePerformanceRadar"\)/);
  assert.match(profile, /new IntersectionObserver/);
});

test("narrow profile views still reject unauthenticated requests before database access", async () => {
  const { GET } = await import("../app/api/account/profile/route");
  const response = await GET(
    new Request("http://localhost/api/account/profile?view=profile"),
  );

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { message: "Not authenticated" });
});
