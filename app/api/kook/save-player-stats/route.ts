import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { allowsCompatibilityRead, unsupportedRead } from "@/lib/verified-facts-policy";
import { getLzyumiRankRows, formatLzyumiRank } from "@/lib/hub-profile";
import {
  hasLzyumiRecentStatData,
  LzyumiSnapshotValidationError,
  normalizeLzyumiRankedGames,
  shouldRefreshLzyumiSnapshots,
  toStoredLzyumiProfileSnapshot,
  toStoredLzyumiRecentStatSnapshot,
  validateLzyumiSnapshotIdentity,
} from "@/lib/lzyumi-snapshot";
import {
  parseLzyumiSnapshotVersion,
  replaceLzyumiSnapshotIfCurrent,
} from "@/lib/lzyumi-snapshot-write";

export const dynamic = "force-dynamic";

function unauthorized(request: NextRequest) {
  const secret = request.headers.get("x-ecl-kook-secret");
  return !process.env.ECL_KOOK_BOT_SECRET || secret !== process.env.ECL_KOOK_BOT_SECRET;
}

function getCurrentRank(raw: unknown): string | null {
  const ranks = getLzyumiRankRows(raw);
  const rank = ranks.solo ?? ranks.flex;
  const formatted = formatLzyumiRank(rank);
  return formatted.label === "Unranked" ? null : formatted.label;
}

export async function POST(request: NextRequest) {
  if (unauthorized(request)) {
    return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
  }
  if (!allowsCompatibilityRead()) return unsupportedRead();

  let body: {
    profileId?: string;
    expectedLastLookupAt?: unknown;
    rawProfile?: unknown;
    recentStat?: unknown;
    soloGames?: unknown;
    flexGames?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { profileId, rawProfile, recentStat, soloGames, flexGames } = body;
  if (!profileId || !rawProfile) {
    return NextResponse.json({ error: "profileId and rawProfile required" }, { status: 400 });
  }

  const profile = await prisma.accountProfile.findFirst({
    where: {
      id: profileId,
      accountStatus: "ACTIVE",
      verificationStatus: "VERIFIED",
    },
    select: {
      id: true,
      riotName: true,
      riotTag: true,
      chinaServerId: true,
      openId: true,
      lzyumiLastLookupAt: true,
      lzyumiRawProfile: true,
      lzyumiRankedGames: true,
    },
  });
  if (!profile) return NextResponse.json({ error: "Profile not found" }, { status: 404 });
  if (!profile.chinaServerId) {
    return NextResponse.json({ error: "Profile is missing a China server" }, { status: 409 });
  }

  try {
    const hasExpectedVersion = Object.prototype.hasOwnProperty.call(
      body,
      "expectedLastLookupAt",
    );
    const expectedVersion = hasExpectedVersion
      ? parseLzyumiSnapshotVersion(body.expectedLastLookupAt)
      : null;
    if (expectedVersion && !expectedVersion.ok) {
      return NextResponse.json({ error: "Invalid snapshot version" }, { status: 400 });
    }
    if (
      !hasExpectedVersion &&
      !shouldRefreshLzyumiSnapshots(
        profile.lzyumiRawProfile,
        profile.lzyumiRankedGames,
        profile.lzyumiLastLookupAt,
      )
    ) {
      return NextResponse.json({
        ok: true,
        skipped: true,
        reason: "fresh-snapshot",
        fetchedAt: profile.lzyumiLastLookupAt?.toISOString() ?? null,
      });
    }

    const identity = validateLzyumiSnapshotIdentity({
      rawProfile,
      riotName: profile.riotName,
      riotTag: profile.riotTag,
      areaId: profile.chinaServerId,
      existingOpenId: profile.openId,
    });
    const rankedGames = normalizeLzyumiRankedGames(soloGames, flexGames);
    const ranks = getLzyumiRankRows(rawProfile);
    const hasRanks = Boolean(ranks.solo || ranks.flex);
    const validatedRawProfile = toStoredLzyumiProfileSnapshot(rawProfile);
    const validatedRecentStat = hasLzyumiRecentStatData(recentStat)
      ? toStoredLzyumiRecentStatSnapshot(recentStat)
      : null;
    const fetchedAt = new Date();
    const replaced = await replaceLzyumiSnapshotIfCurrent({
      database: prisma,
      target: {
        ...profile,
        lzyumiLastLookupAt: expectedVersion?.ok
          ? expectedVersion.value
          : profile.lzyumiLastLookupAt,
      },
      data: {
        openId: identity.openId,
        lzyumiVerifiedAt: fetchedAt,
        lzyumiLastLookupAt: fetchedAt,
        lzyumiRawProfile: validatedRawProfile as Prisma.InputJsonValue,
        lzyumiRecentStat: validatedRecentStat
          ? (validatedRecentStat as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        lzyumiRankedGames: rankedGames as Prisma.InputJsonValue,
        currentRank: hasRanks ? getCurrentRank(rawProfile) : null,
      },
    });
    if (!replaced) {
      return NextResponse.json({
        ok: true,
        skipped: true,
        reason: "concurrent-refresh",
      });
    }

    return NextResponse.json({
      ok: true,
      skipped: false,
      hasRanks,
      hasRecentStat: Boolean(validatedRecentStat),
      openId: identity.openId,
    });
  } catch (error) {
    if (error instanceof LzyumiSnapshotValidationError) {
      const status = error.code === "INVALID_SNAPSHOT" ? 422 : 409;
      return NextResponse.json({ error: error.message, code: error.code }, { status });
    }
    throw error;
  }
}
