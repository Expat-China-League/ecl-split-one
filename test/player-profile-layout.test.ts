import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { isPlayerProfileLayoutV2Enabled } from "../lib/player-profile-layout-runtime.ts";

test("player profile V2 is default-on with an exact false legacy rollback", () => {
  assert.equal(isPlayerProfileLayoutV2Enabled({}), true);
  assert.equal(isPlayerProfileLayoutV2Enabled({ PLAYER_PROFILE_LAYOUT_V2_ENABLED: "true" }), true);
  assert.equal(isPlayerProfileLayoutV2Enabled({ PLAYER_PROFILE_LAYOUT_V2_ENABLED: "FALSE" }), true);
  assert.equal(isPlayerProfileLayoutV2Enabled({ PLAYER_PROFILE_LAYOUT_V2_ENABLED: "false" }), false);
});

test("profile routes hide the duplicated shell header only while V2 is active", async () => {
  const [ownPage, publicPage] = await Promise.all([
    readFile("app/(hub)/hub/me/page.tsx", "utf8"),
    readFile("app/(hub)/hub/players/[slug]/page.tsx", "utf8"),
  ]);

  for (const source of [ownPage, publicPage]) {
    assert.match(source, /isPlayerProfileLayoutV2Enabled\(\)/);
    assert.match(source, /hideHeader=\{playerProfileLayoutV2Enabled\}/);
    assert.match(source, /layoutV2Enabled=\{playerProfileLayoutV2Enabled\}/);
  }
});

test("both owner layouts use the worker when enabled and reload the saved account profile", async () => {
  const [ownPage, publicPage, profile] = await Promise.all([
    readFile("app/(hub)/hub/me/page.tsx", "utf8"),
    readFile("app/(hub)/hub/players/[slug]/page.tsx", "utf8"),
    readFile("components/account/PlayerProfileView.tsx", "utf8"),
  ]);

  assert.match(ownPage, /ownerWorkerRefreshEnabled=\{isLzyumiOwnerWorkerRefreshEnabled\(\)\}/);
  assert.doesNotMatch(publicPage, /ownerWorkerRefreshEnabled=/);
  assert.match(profile, /manualRefreshPermitsEnabled: manualRefreshPermitsEnabled \|\| useOwnerWorkerRefresh/);
  assert.match(profile, /\{!useManualRefresh && showWorkerRefreshAction && \([\s\S]*?onClick=\{refreshWorkerLeagueData\}/);
  assert.match(profile, /workerRefreshScope === "owner"\) setProfileLoadAttempt\(\(attempt\) => attempt \+ 1\)/);
});

test("V2 switches the complete profile data context without replacing the legacy layout", async () => {
  const profile = await readFile("components/account/PlayerProfileView.tsx", "utf8");

  assert.match(profile, /if \(layoutV2Enabled\)/);
  assert.match(profile, /type ProfileDataContext = "inhouse" \| RankedQueue/);
  assert.match(profile, /useState<ProfileDataContext>\("inhouse"\)/);
  assert.match(profile, /aria-label="Player statistics"/);
  assert.match(profile, /\["inhouse", "ECL Inhouse"\]/);
  assert.match(profile, /\["solo", "Solo\/Duo"\]/);
  assert.match(profile, /\["flex", "Flex"\]/);
  assert.match(profile, /profileDataContext === "inhouse" \? \(/);
  assert.doesNotMatch(profile, /onQueueChange/);
  assert.match(profile, /<InhouseMatchHistory/);
  const history = await readFile("components/account/ProfileMatchHistoryList.tsx", "utf8");
  assert.match(profile, /<ProfileMatchHistoryList entries=\{entries\} label="Inhouse match history" inhouse/);
  assert.match(history, /slice\(0, 6\)/);
  assert.match(history, /View all inhouse matches/);
  assert.match(history, /<details onToggle=/);
  assert.match(history, /<Link href=\{game.href\}/);
  assert.match(history, /aria-label="Final items"/);
  assert.match(profile, /function ProfileMatchHistoryPreview\(/);
  assert.match(profile, /<ChampionsPanel/);
});

test("V2 keeps the identity hero compact while detailed summaries live in the active tab", async () => {
  const profile = await readFile("components/account/PlayerProfileView.tsx", "utf8");

  const hero = profile.slice(profile.indexOf('className="@container'), profile.indexOf('role="tablist"'));
  assert.match(hero, /<ProfileHeroRole role=\{profile\.primaryRole\} label="Primary"/);
  assert.match(hero, /<ProfileHeroRole role=\{profile\.secondaryRole\} label="Secondary"/);
  assert.match(hero, /<dl aria-label="Player ranks"/);
  assert.match(profile, /function HeroRankSummary\(/);
  assert.match(profile, /label="ECL Rank"/);
  assert.match(profile, /label="Solo\/Duo"/);
  assert.match(profile, /label="Flex"/);
  assert.match(profile, /id="profile-data-panel"/);
  assert.doesNotMatch(
    profile,
    /lg:grid-cols-\[minmax\(18rem,0\.9fr\)_minmax\(0,1\.6fr\)\]/,
  );
  assert.doesNotMatch(
    profile,
    /min-\[1120px\]:grid-cols-\[minmax\(20rem,24rem\)_minmax\(0,1fr\)\]/,
  );
});

test("V2 keeps Riot refresh visible beside the hero ranks without duplicating the action in ranked tabs", async () => {
  const profile = await readFile("components/account/PlayerProfileView.tsx", "utf8");

  assert.match(
    profile,
    /label="Flex"[\s\S]*onClick=\{useManualRefresh \? manuallyRefreshLeagueData : refreshWorkerLeagueData\}[\s\S]*role="tablist"/,
  );
  assert.equal(profile.match(/Refresh Riot stats/g)?.length, 1);
  assert.doesNotMatch(profile, /id="profile-data-panel"[\s\S]*Refresh ranked/);
});

test("V2 keeps the performance summary compact and reserves outcome colors for wins and losses", async () => {
  const profile = await readFile("components/account/PlayerProfileView.tsx", "utf8");

  assert.match(profile, /bg-\[#191a1f\] p-4[\s\S]*sm:p-5/);
  assert.match(profile, /mt-4 grid grid-cols-2 gap-2 lg:grid-cols-4/);
  assert.match(profile, /label="ECL Rank"[\s\S]*accent="text-white"/);
  assert.match(profile, /label="Rank"[\s\S]*value=\{inhouseLoading[\s\S]*<span className="text-\[#48f0df\]">\{inhouse\?\.wins/);
  assert.match(profile, /<span className="text-\[#ff5060\]">\{inhouse\?\.losses/);
});

test("V2 gives cover and avatar media enough responsive space", async () => {
  const profile = await readFile("components/account/PlayerProfileView.tsx", "utf8");

  assert.match(profile, /h-\[clamp\(13rem,22vw,22rem\)\]/);
  assert.match(profile, /relative z-10 -mt-8[^"]*size-24[^"]*@md:size-36/);
  assert.match(profile, /<ProfileImagePreview src=\{safeBannerUrl\}/);
  assert.match(profile, /<ProfileImagePreview src=\{safeAvatarUrl\}/);
  assert.match(profile, /safeAvatarUrl[\s\S]*bg-\[#101116\] object-contain/);
  assert.match(profile, /style=\{\{ objectPosition: `50% \$\{bannerPositionY\}%` \}\}/);
});
