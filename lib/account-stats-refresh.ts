import { Prisma } from "@prisma/client";
import {
  fetchLzyumiRankedGames,
  fetchLzyumiRecentStat,
  lookupLzyumiIdentity,
  lookupLzyumiProfile,
  recoverLzyumiPlayersFromRankedGames,
  type LzyumiLookupResponse,
  type LzyumiRecoveredPlayer,
} from "@/lib/lzyumi";
import { formatLzyumiRank, getLzyumiRankRows } from "@/lib/hub-profile";
import {
  canReplaceWithSoloOnly,
  hasLzyumiRecentStatData,
  verifiedRankScope,
  normalizeLzyumiRankedGames,
  toStoredLzyumiProfileSnapshot,
  toStoredLzyumiRecentStatSnapshot,
  validateLzyumiSnapshotIdentity,
} from "@/lib/lzyumi-snapshot";
import { lzyumiSnapshotWriteWhere, replaceLzyumiSnapshotIfCurrent } from "@/lib/lzyumi-snapshot-write";
import { prisma } from "@/lib/prisma";
import { DeferredVerifiedRead, type VerifiedReadOptions } from "@/lib/verified-refresh-budget";

export const LZYUMI_REFRESH_INTERVAL_MS = 1000 * 60 * 60 * 12;

type RefreshableProfile = {
  id: string;
  openId: string | null;
  chinaServerId: number | null;
  riotName: string;
  riotTag: string;
  lzyumiLastLookupAt: Date | null;
};

function hasRankRows(value: unknown) {
  const ranks = getLzyumiRankRows(value);
  return Boolean(ranks.solo || ranks.flex);
}

function getCurrentRankFromRawProfile(value: unknown) {
  const ranks = getLzyumiRankRows(value);
  const rank = ranks.solo ?? ranks.flex;
  const formatted = formatLzyumiRank(rank);

  return formatted.label === "Unranked" ? null : formatted.label;
}

function rejectedMessage(result: PromiseRejectedResult, label: string) {
  const reason = result.reason;
  const message = reason instanceof Error ? reason.message : String(reason || "Unknown error");
  return `${label}: ${message}`;
}

function withRecoveredProfileData({
  rawProfile,
  recovered,
  riotName,
  riotTag,
  areaId,
}: {
  rawProfile: LzyumiLookupResponse;
  recovered: LzyumiRecoveredPlayer[];
  riotName: string;
  riotTag: string;
  areaId: number;
}) {
  const rankedRows = recovered
    .map((item) => item.rank)
    .filter((rank): rank is NonNullable<typeof rank> => Boolean(rank));

  if (!recovered.length && !rankedRows.length) return rawProfile;

  return {
    ...rawProfile,
    battleInfo: {
      ...(rawProfile.battleInfo ?? {}),
      nameInfoNew: `${riotName}#${riotTag}`,
      openId: recovered[0]?.openId ?? rawProfile.battleInfo?.openId,
      areaId,
      mapOneInfoList: rankedRows,
    },
  } satisfies LzyumiLookupResponse;
}

async function lookupProfileForRefresh(profile: RefreshableProfile) {
  if (profile.riotTag) {
    const identity = await lookupLzyumiIdentity({
      riotName: profile.riotName,
      riotTag: profile.riotTag,
      areaId: profile.chinaServerId!,
    });

    if (identity.status === "mismatch") {
      throw new Error(
        `ecl.gg resolved ${identity.resolvedName ?? "another account"} instead of ${profile.riotName}#${profile.riotTag}.`,
      );
    }

    return identity.rawProfile;
  }

  return lookupLzyumiProfile({ riotName: profile.riotName, areaId: profile.chinaServerId! });
}

export async function refreshAccountProfileStats(profile: RefreshableProfile, options: VerifiedReadOptions = {}) {
  if (!profile.chinaServerId || !profile.riotName || !profile.riotTag) {
    return {
      ok: false,
      profileId: profile.id,
      message: "Profile is missing a complete Riot ID or China server.",
    };
  }

  const source = process.env.ECL_FACTS_SCHEDULED_SOURCE || "legacy";
  if (source !== "legacy") {
    const fresh = source === "verified"
      ? await import("@/lib/verified-refresh")
          .then(({ readVerifiedReplacement }) => readVerifiedReplacement(profile, options))
          .catch(error => {
            if (options.attempt && error?.code === "deadline") {
              throw new DeferredVerifiedRead(new Date(error.retryAt ?? Date.now()));
            }
            return null;
          })
      : null;
    if (!fresh) {
      return { ok: false, profileId: profile.id, message: "Verified player evidence is unavailable." };
    }
    const scope = verifiedRankScope(fresh.rawProfile, { data: fresh.rankedGames.flexGames });
    if (scope === "invalid") return { ok: false, profileId: profile.id, message: "Invalid verified rank evidence." };
    if (scope === "solo") {
      const previous = await prisma.accountProfile.findFirst({
        where: lzyumiSnapshotWriteWhere(profile),
        select: { lzyumiRawProfile: true, lzyumiRankedGames: true, lzyumiLastLookupAt: true },
      });
      if (!previous) return { ok: true, profileId: profile.id, skipped: true, reason: "concurrent-refresh" as const };
      if (!canReplaceWithSoloOnly(previous)) {
        return { ok: false, profileId: profile.id, message: "Verified Flex evidence is insufficient for replacement." };
      }
    }
    if (options.signal?.aborted || Date.now() >= (options.deadline ?? Infinity)) {
      if (options.attempt) throw new DeferredVerifiedRead(new Date());
      return { ok: false, profileId: profile.id, message: "Verified refresh was interrupted." };
    }
    const age = Date.now() - fresh.fetchedAt.getTime();
    if (age < 0 || age >= 5 * 60_000) {
      return { ok: false, profileId: profile.id, message: "Verified player evidence is stale." };
    }
    const replaced = await replaceLzyumiSnapshotIfCurrent({
      database: prisma, target: profile, attempt: options.attempt,
      data: {
        openId: fresh.identity.openId,
        lzyumiVerifiedAt: fresh.fetchedAt,
        lzyumiLastLookupAt: fresh.fetchedAt,
        lzyumiRawProfile: fresh.rawProfile as Prisma.InputJsonValue,
        lzyumiRankedGames: fresh.rankedGames as Prisma.InputJsonValue,
        lzyumiRecentStat: Prisma.JsonNull,
        currentRank: getCurrentRankFromRawProfile(fresh.rawProfile),
      },
    });
    if (!replaced) return { ok: true, profileId: profile.id, skipped: true, reason: "concurrent-refresh" as const };
    return {
      ok: true, profileId: profile.id, skipped: false,
      rawProfile: "fulfilled" as const, rankedGames: "fulfilled" as const, recentStat: "unavailable" as const,
      rankRows: hasRankRows(fresh.rawProfile),
    };
  }

  const lookupName = profile.riotTag
    ? `${profile.riotName}#${profile.riotTag}`
    : profile.riotName;
  const [rawProfile, rankedGames] = await Promise.allSettled([
    lookupProfileForRefresh(profile),
    fetchLzyumiRankedGames({ riotName: lookupName, areaId: profile.chinaServerId }),
  ]);

  if (rawProfile.status === "rejected" || rankedGames.status === "rejected") {
    return {
      ok: false,
      profileId: profile.id,
      message: [
        "The complete ECL.GG snapshot could not be refreshed.",
        ...(rawProfile.status === "rejected" ? [rejectedMessage(rawProfile, "profile")] : []),
        ...(rankedGames.status === "rejected" ? [rejectedMessage(rankedGames, "ranked")] : []),
      ].join(" "),
    };
  }

  const freshOpenId = rawProfile.value.battleInfo?.openId ?? null;
  const recoveredPlayers =
    !freshOpenId
      ? await recoverLzyumiPlayersFromRankedGames({
          riotName: profile.riotName,
          riotTag: profile.riotTag,
          areaId: profile.chinaServerId,
          rankedGames: rankedGames.value,
        }).catch(() => [])
      : [];
  const recoveredOpenId = recoveredPlayers[0]?.openId ?? null;
  const profileForStorage =
    !hasRankRows(rawProfile.value) && recoveredOpenId
      ? withRecoveredProfileData({
          rawProfile: rawProfile.value,
          recovered: recoveredPlayers,
          riotName: profile.riotName,
          riotTag: profile.riotTag,
          areaId: profile.chinaServerId,
        })
      : rawProfile.value;

  let identity;
  let normalizedRankedGames;
  try {
    identity = validateLzyumiSnapshotIdentity({
      rawProfile: profileForStorage,
      riotName: profile.riotName,
      riotTag: profile.riotTag,
      areaId: profile.chinaServerId,
      existingOpenId: profile.openId,
    });
    normalizedRankedGames = normalizeLzyumiRankedGames(
      rankedGames.value.soloGames,
      rankedGames.value.flexGames,
    );
  } catch (error) {
    return {
      ok: false,
      profileId: profile.id,
      message: error instanceof Error ? error.message : "The ECL.GG snapshot failed validation.",
    };
  }

  const recentStat = await fetchLzyumiRecentStat({
    openId: identity.openId,
    areaId: profile.chinaServerId,
  }).then(
    (value) => ({ status: "fulfilled" as const, value }),
    (reason) => ({ status: "rejected" as const, reason }),
  );

  const storedRankRows = hasRankRows(profileForStorage);
  const validatedRawProfile = toStoredLzyumiProfileSnapshot(profileForStorage);
  const validatedRecentStat =
    recentStat.status === "fulfilled" && hasLzyumiRecentStatData(recentStat.value)
      ? toStoredLzyumiRecentStatSnapshot(recentStat.value)
      : null;
  const fetchedAt = new Date();
  const updateData: Prisma.AccountProfileUpdateManyMutationInput = {
    openId: identity.openId,
    lzyumiVerifiedAt: fetchedAt,
    lzyumiLastLookupAt: fetchedAt,
    lzyumiRawProfile: validatedRawProfile as Prisma.InputJsonValue,
    lzyumiRankedGames: normalizedRankedGames as Prisma.InputJsonValue,
    lzyumiRecentStat: validatedRecentStat
      ? (validatedRecentStat as Prisma.InputJsonValue)
      : Prisma.JsonNull,
    currentRank: storedRankRows ? getCurrentRankFromRawProfile(profileForStorage) : null,
  };

  const replaced = await replaceLzyumiSnapshotIfCurrent({
    database: prisma,
    target: profile,
    data: updateData,
  });

  if (!replaced) {
    return {
      ok: true,
      profileId: profile.id,
      skipped: true,
      reason: "concurrent-refresh" as const,
    };
  }

  return {
    ok: true,
    profileId: profile.id,
    skipped: false,
    rawProfile: "fulfilled" as const,
    rankedGames: "fulfilled" as const,
    recentStat:
      validatedRecentStat ? "fulfilled" as const : "unavailable" as const,
    rankRows: storedRankRows,
  };
}

