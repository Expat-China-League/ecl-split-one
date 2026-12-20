import { NextResponse } from "next/server";
import { allowsCompatibilityRead, unsupportedRead } from "@/lib/verified-facts-policy";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAccountFromRequest } from "@/lib/account-auth";
import { privateProfileJson, rejectForeignProfileRequest } from "@/lib/private-profile-response";
import { refreshAccountProfileStats } from "@/lib/account-stats-refresh";
import { verifiedDeadline } from "@/lib/verified-refresh-budget";
import { createUniqueKookVerification, getKookVerificationExpiresAt } from "@/lib/kook-verification";
import { formatLzyumiRank, getLzyumiRankRows } from "@/lib/hub-profile";
import { getChinaServer, fetchLzyumiRecentStat, fetchLzyumiRankedGames, lookupLzyumiIdentity } from "@/lib/lzyumi";
import {
  hasLzyumiRecentStatData,
  normalizeLzyumiRankedGames,
  toStoredLzyumiProfileSnapshot,
  toStoredLzyumiRecentStatSnapshot,
} from "@/lib/lzyumi-snapshot";
import { isSameLzyumiSnapshotWriteTarget } from "@/lib/lzyumi-snapshot-write";
import { syncPlayerForProfile } from "@/lib/player-profile-sync";
import { normalizeRiotPart, normalizeRiotTag, riotIdKey } from "@/lib/riot-id";
import {
  PERFORMANCE_REQUEST_HEADER,
  withPerformanceTrace,
} from "@/lib/performance-timing";
import {
  accountApplicationProfileSelect,
  accountPlayerProfileSelect,
  accountReporterProfileSelect,
  accountSettingsProfileSelect,
  toApplicationProfileDto,
  toPlayerProfileDto,
  toReporterProfileDto,
  toSettingsProfileDto,
  type AccountProfileView,
} from "@/lib/account-profile-dto";

export const preferredRegion = "icn1";
export const maxDuration = 120;

const lzyumiSnapshotWriteTargetSelect = {
  id: true,
  riotName: true,
  riotTag: true,
  chinaServerId: true,
  openId: true,
  lzyumiLastLookupAt: true,
} satisfies Prisma.AccountProfileSelect;

class ConcurrentProfileRefreshError extends Error {}

type ProfilePayload = {
  displayName?: string;
  riotName?: string;
  riotTag?: string;
  chinaServerId?: string | number;
  chinaServerName?: string;
  openId?: string;
  kookUsername?: string;
  kookId?: string;
  wechatId?: string;
  primaryRole?: string;
  secondaryRole?: string;
  currentRank?: string;
  nationality?: string;
  timezone?: string;
  bio?: string;
  avatarStyle?: string;
  avatarUrl?: string;
  bannerUrl?: string;
  dashboardTheme?: string;
  championPool?: unknown;
  privacySettings?: unknown;
};

function clean(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function required(value: unknown) {
  return clean(value).length > 0;
}

function normalizeRiotFields(payload: Pick<ProfilePayload, "riotName" | "riotTag">) {
  return {
    riotName: normalizeRiotPart(payload.riotName),
    riotTag: normalizeRiotTag(payload.riotTag),
  };
}

function riotValidationError(riotName: string, riotTag: string) {
  if (!riotName || !riotTag) {
    return "Riot ID must include a Riot name and tag number.";
  }

  if (riotName.includes("#")) {
    return "Riot name must not include '#'. Enter only the name part.";
  }

  if (riotTag.includes("#") || !/^\d+$/.test(riotTag)) {
    return "Riot tag must be numbers only without '#'.";
  }

  return null;
}

function cleanNumber(value: unknown) {
  const parsed = typeof value === "number" ? value : Number(clean(value));
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function jsonField(value: unknown) {
  if (value === undefined) return undefined;
  return value === null ? Prisma.JsonNull : value;
}

function getCurrentRankFromRawProfile(value: unknown) {
  const ranks = getLzyumiRankRows(value);
  const rank = ranks.solo ?? ranks.flex;
  const formatted = formatLzyumiRank(rank);

  return formatted.label === "Unranked" ? null : formatted.label;
}

function needsInitialLzyumiRefresh(profile: {
  lzyumiRawProfile?: unknown;
  lzyumiRecentStat?: unknown;
  lzyumiRankedGames?: unknown;
}) {
  return !profile.lzyumiRawProfile || !profile.lzyumiRankedGames;
}

async function runInitialLzyumiRefresh(profile: {
  id: string;
  openId: string | null;
  chinaServerId: number | null;
  riotName: string;
  riotTag: string;
  lzyumiLastLookupAt: Date | null;
  lzyumiRawProfile?: unknown;
  lzyumiRecentStat?: unknown;
  lzyumiRankedGames?: unknown;
}, deadline: number, signal: AbortSignal) {
  if (!needsInitialLzyumiRefresh(profile)) return;

  try {
    await refreshAccountProfileStats(profile, { deadline, signal });
  } catch (error) {
    console.warn("Initial Lzyumi refresh failed:", error);
  }
}

async function resolveLzyumiIdentity(body: ProfilePayload) {
  const riotName = clean(body.riotName);
  const riotTag = clean(body.riotTag);
  const server = getChinaServer(cleanNumber(body.chinaServerId), clean(body.chinaServerName));

  if (!riotName || !riotTag) return null;

  try {
    const identity = await lookupLzyumiIdentity({
      riotName,
      riotTag,
      areaId: server.id,
    });

    // Fetch recent stat and ranked games in parallel if we have an openId
    const openId = identity.status === "matched" ? identity.openId : identity.rawProfile?.battleInfo?.openId;
    let recentStat = null;
    let rankedGames = null;
    if (openId) {
      try {
        recentStat = await fetchLzyumiRecentStat({ openId, areaId: server.id });
      } catch (err) {
        console.warn("Lzyumi recent stat fetch failed:", err);
      }
    }
    try {
      rankedGames = await fetchLzyumiRankedGames({
        riotName: `${riotName}#${riotTag}`,
        areaId: server.id,
      });
    } catch (err) {
      console.warn("Lzyumi ranked games fetch failed:", err);
    }

    return { identity, recentStat, rankedGames };
  } catch (error) {
    console.warn("Lzyumi identity lookup failed:", error);
    return null;
  }
}

function lzyumiData(body: ProfilePayload, result: Awaited<ReturnType<typeof resolveLzyumiIdentity>>) {
  const server = getChinaServer(cleanNumber(body.chinaServerId), clean(body.chinaServerName));
  const now = new Date();
  const identity = result?.identity ?? null;
  const recentStat = result?.recentStat ?? null;
  const rankedGames = result?.rankedGames ?? null;

  if (identity?.status === "mismatch") {
    throw new Error(
      `ecl.gg resolved ${identity.resolvedName ?? "another account"} instead of ${clean(
        body.riotName,
      )}#${clean(body.riotTag)}.`,
    );
  }

  let normalizedRankedGames: ReturnType<typeof normalizeLzyumiRankedGames> | null = null;
  try {
    normalizedRankedGames = normalizeLzyumiRankedGames(
      rankedGames?.soloGames,
      rankedGames?.flexGames,
    );
  } catch {
    normalizedRankedGames = null;
  }
  const snapshotComplete = identity?.status === "matched" && normalizedRankedGames !== null;
  const validatedRawProfile =
    snapshotComplete && identity.rawProfile
      ? toStoredLzyumiProfileSnapshot(identity.rawProfile, now)
      : null;
  const validatedRecentStat =
    snapshotComplete && hasLzyumiRecentStatData(recentStat)
      ? toStoredLzyumiRecentStatSnapshot(recentStat, now)
      : null;

  return {
    chinaServerId: identity?.areaId ?? server.id,
    chinaServerName: identity?.areaName ?? server.name,
    openId:
      identity?.status === "matched"
        ? identity.openId
        : undefined,
    lzyumiVerifiedAt: identity?.status === "matched" ? now : undefined,
    lzyumiLastLookupAt: snapshotComplete ? now : undefined,
    lzyumiRawProfile:
      validatedRawProfile
        ? (validatedRawProfile as Prisma.InputJsonValue)
        : undefined,
    lzyumiRecentStat:
      snapshotComplete
        ? validatedRecentStat
          ? (validatedRecentStat as Prisma.InputJsonValue)
          : Prisma.JsonNull
        : undefined,
    lzyumiRankedGames:
      snapshotComplete ? (normalizedRankedGames as Prisma.InputJsonValue) : undefined,
    currentRank:
      snapshotComplete ? getCurrentRankFromRawProfile(identity.rawProfile) : undefined,
    snapshotComplete,
  };
}

export async function GET(request: Request) {
  const rejected = rejectForeignProfileRequest(request);
  if (rejected) return rejected;
  return withPerformanceTrace({
    route: "api.account.profile.get",
    requestId: request.headers.get(PERFORMANCE_REQUEST_HEADER),
  }, async (trace) => {
    const account = await trace.phase("api.authentication", () => getAccountFromRequest(request));

    if (!account) {
      return trace.phaseSync("api.serialization", () =>
        privateProfileJson({ message: "Not authenticated" }, 401),
      );
    }

    const views = new URL(request.url).searchParams.getAll("view");
    const requestedView = views[0] ?? "settings";
    if (views.length > 1 || !["profile", "settings", "application", "reporter"].includes(requestedView)) {
      return trace.phaseSync("api.serialization", () =>
        privateProfileJson({ message: "Unknown profile view" }, 400),
      );
    }

    const view = requestedView as AccountProfileView;
    const ownerRead = process.env.ECL_FACTS_OWNER_READ ?? "legacy";
    if (view === "profile" && ownerRead !== "legacy") {
      const url = new URL(request.url);
      const origin = request.headers.get("origin");
      const site = request.headers.get("sec-fetch-site");
      if ((origin !== null && origin !== url.origin) || (site !== null && site !== "same-origin")) {
        return NextResponse.json({ message: "Forbidden" }, {
          status: 403, headers: { "Cache-Control": "private, no-store" },
        });
      }
      if (ownerRead !== "cached" || !["test", "development"].includes(process.env.NODE_ENV)
        || url.searchParams.size !== 1) return unsupportedRead();
      try {
        const { readVerifiedOwnerProfile } = await import("@/lib/verified-owner-profile");
        const profile = await readVerifiedOwnerProfile(account.id);
        return NextResponse.json({ profile }, { headers: { "Cache-Control": "private, no-store" } });
      } catch {
        return unsupportedRead();
      }
    }

    const profile = await trace.phase("database.profile", async () => {
      const where = { userId: account.id };

      if (view === "profile") {
        const result = await prisma.accountProfile.findUnique({
          where,
          select: accountPlayerProfileSelect,
        });
        return result ? toPlayerProfileDto(result) : null;
      }

      if (view === "application") {
        const result = await prisma.accountProfile.findUnique({
          where,
          select: accountApplicationProfileSelect,
        });
        return result ? toApplicationProfileDto(result) : null;
      }

      if (view === "reporter") {
        const result = await prisma.accountProfile.findUnique({
          where,
          select: accountReporterProfileSelect,
        });
        return result ? toReporterProfileDto(result) : null;
      }

      const result = await prisma.accountProfile.findUnique({
        where,
        select: accountSettingsProfileSelect,
      });
      return result ? toSettingsProfileDto(result) : null;
    });

    return trace.phaseSync("api.serialization", () =>
      privateProfileJson({ profile }),
    );
  });
}

export async function POST(request: Request) {
  const deadline = verifiedDeadline();
  const account = await getAccountFromRequest(request);

  if (!account) {
    return NextResponse.json({ message: "Not authenticated" }, { status: 401 });
  }

  const body = (await request.json()) as ProfilePayload;
  const normalizedRiot = normalizeRiotFields(body);
  const riotError = riotValidationError(normalizedRiot.riotName, normalizedRiot.riotTag);

  if (riotError) {
    return NextResponse.json({ message: riotError }, { status: 400 });
  }

  const normalizedBody: ProfilePayload = {
    ...body,
    riotName: normalizedRiot.riotName,
    riotTag: normalizedRiot.riotTag,
  };

  const expectedSnapshotTarget = await prisma.accountProfile.findUnique({
    where: { userId: account.id },
    select: lzyumiSnapshotWriteTargetSelect,
  });

  if (!allowsCompatibilityRead()) return unsupportedRead();
  const identity = await resolveLzyumiIdentity(normalizedBody);
  let lzyumi;

  try {
    lzyumi = lzyumiData(normalizedBody, identity);
  } catch (error) {
    return NextResponse.json(
      { message: error instanceof Error ? error.message : "ecl.gg identity mismatch." },
      { status: 409 },
    );
  }

  const missing = [
    ["displayName", normalizedBody.displayName],
    ["riotName", normalizedBody.riotName],
    ["riotTag", normalizedBody.riotTag],
    ["kookUsername", normalizedBody.kookUsername],
    ["primaryRole", normalizedBody.primaryRole],
    ["timezone", normalizedBody.timezone],
  ].filter(([, value]) => !required(value));

  if (missing.length > 0) {
    return NextResponse.json(
      { message: "Missing required fields", fields: missing.map(([field]) => field) },
      { status: 400 }
    );
  }

  const expiresAt = getKookVerificationExpiresAt();

  let profile;
  try {
    profile = await prisma.$transaction(async (tx) => {
    const user = await tx.user.upsert({
      where: {
        id: account.id,
      },
      update: {
        email: account.email,
      },
      create: {
        id: account.id,
        email: account.email,
      },
    });

    await tx.$queryRaw(Prisma.sql`
      SELECT id
      FROM public."AccountProfile"
      WHERE "userId" = ${account.id}
      FOR UPDATE
    `);
    const currentSnapshotTarget = await tx.accountProfile.findUnique({
      where: { userId: account.id },
      select: lzyumiSnapshotWriteTargetSelect,
    });
    if (
      Boolean(currentSnapshotTarget) !== Boolean(expectedSnapshotTarget) ||
      (
        currentSnapshotTarget &&
        expectedSnapshotTarget &&
        !isSameLzyumiSnapshotWriteTarget(currentSnapshotTarget, expectedSnapshotTarget)
      )
    ) {
      throw new ConcurrentProfileRefreshError();
    }

    const savedProfile = currentSnapshotTarget
      ? await tx.accountProfile.update({
      where: { id: currentSnapshotTarget.id },
      data: {
        displayName: clean(body.displayName),
        email: account.email,
        riotName: clean(normalizedBody.riotName),
        riotTag: clean(normalizedBody.riotTag),
        chinaServerId: lzyumi.chinaServerId,
        chinaServerName: lzyumi.chinaServerName,
        openId: lzyumi.openId,
        lzyumiVerifiedAt: lzyumi.lzyumiVerifiedAt,
        lzyumiLastLookupAt: lzyumi.lzyumiLastLookupAt,
        lzyumiRawProfile: lzyumi.lzyumiRawProfile,
        lzyumiRecentStat: lzyumi.lzyumiRecentStat,
        lzyumiRankedGames: lzyumi.lzyumiRankedGames,
        kookUsername: clean(body.kookUsername),
        wechatId: clean(body.wechatId) || null,
        primaryRole: clean(body.primaryRole),
        secondaryRole: clean(body.secondaryRole) || null,
        currentRank: lzyumi.snapshotComplete ? lzyumi.currentRank : undefined,
        nationality: clean(body.nationality) || null,
        timezone: clean(body.timezone) || null,
        bio: clean(body.bio) || null,
        avatarStyle: clean(body.avatarStyle) || "crest",
        avatarUrl: clean(body.avatarUrl) || null,
        bannerUrl: clean(body.bannerUrl) || null,
        dashboardTheme: clean(body.dashboardTheme) || "crimson",
        championPool: jsonField(body.championPool),
        privacySettings: jsonField(body.privacySettings),
      },
    })
      : await tx.accountProfile.create({
      data: {
        userId: user.id,
        displayName: clean(body.displayName),
        email: account.email,
        riotName: clean(normalizedBody.riotName),
        riotTag: clean(normalizedBody.riotTag),
        chinaServerId: lzyumi.chinaServerId,
        chinaServerName: lzyumi.chinaServerName,
        openId: lzyumi.openId ?? null,
        lzyumiVerifiedAt: lzyumi.lzyumiVerifiedAt,
        lzyumiLastLookupAt: lzyumi.lzyumiLastLookupAt,
        lzyumiRawProfile: lzyumi.lzyumiRawProfile,
        lzyumiRecentStat: lzyumi.lzyumiRecentStat,
        lzyumiRankedGames: lzyumi.lzyumiRankedGames,
        kookUsername: clean(body.kookUsername),
        kookId: null,
        wechatId: clean(body.wechatId) || null,
        primaryRole: clean(body.primaryRole),
        secondaryRole: clean(body.secondaryRole) || null,
        currentRank: lzyumi.snapshotComplete ? lzyumi.currentRank : null,
        nationality: clean(body.nationality) || null,
        timezone: clean(body.timezone) || null,
        bio: clean(body.bio) || null,
        avatarStyle: clean(body.avatarStyle) || "crest",
        avatarUrl: clean(body.avatarUrl) || null,
        bannerUrl: clean(body.bannerUrl) || null,
        dashboardTheme: clean(body.dashboardTheme) || "crimson",
        championPool: jsonField(body.championPool) ?? {},
        privacySettings: jsonField(body.privacySettings) ?? {},
      },
    });

    const existingPending = await tx.kookVerification.findFirst({
      where: {
        profileId: savedProfile.id,
        status: "PENDING",
        expiresAt: {
          gt: new Date(),
        },
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    if (!existingPending && savedProfile.verificationStatus !== "VERIFIED") {
      await createUniqueKookVerification(tx, savedProfile.id, expiresAt);
    }

    return tx.accountProfile.findUnique({
      where: {
        id: savedProfile.id,
      },
      include: {
        kookVerifications: {
          orderBy: {
            createdAt: "desc",
          },
          take: 1,
        },
      },
    });
    });
  } catch (error) {
    if (
      error instanceof ConcurrentProfileRefreshError ||
      (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
    ) {
      return NextResponse.json(
        { message: "A newer profile snapshot or Riot identity is already stored.", code: "CONCURRENT_REFRESH" },
        { status: 409 },
      );
    }
    throw error;
  }

  if (profile) {
    await runInitialLzyumiRefresh(profile, deadline, request.signal);
  }

  const responseProfile = profile
    ? await prisma.accountProfile.findUnique({
        where: { id: profile.id },
        select: accountSettingsProfileSelect,
      })
    : null;

  return NextResponse.json({
    profile: responseProfile ? toSettingsProfileDto(responseProfile) : null,
  });
}

export async function PATCH(request: Request) {
  const account = await getAccountFromRequest(request);

  if (!account) {
    return NextResponse.json({ message: "Not authenticated" }, { status: 401 });
  }

  const body = (await request.json()) as ProfilePayload;
  const shouldResolveLzyumi =
    body.riotName !== undefined ||
    body.riotTag !== undefined ||
    body.chinaServerId !== undefined ||
    body.chinaServerName !== undefined;
  const existing = shouldResolveLzyumi
    ? await prisma.accountProfile.findUnique({ where: { userId: account.id } })
    : null;
  const mergedForLookup: ProfilePayload = existing
    ? {
        riotName: existing.riotName,
        riotTag: existing.riotTag,
        chinaServerId: existing.chinaServerId ?? undefined,
        chinaServerName: existing.chinaServerName ?? undefined,
        ...body,
      }
    : body;
  if (shouldResolveLzyumi && !allowsCompatibilityRead()) return unsupportedRead();
  const identity = shouldResolveLzyumi ? await resolveLzyumiIdentity(mergedForLookup) : null;
  let lzyumi: ReturnType<typeof lzyumiData> | null = null;

  try {
    lzyumi = shouldResolveLzyumi ? lzyumiData(mergedForLookup, identity) : null;
  } catch (error) {
    return NextResponse.json(
      { message: error instanceof Error ? error.message : "ecl.gg identity mismatch." },
      { status: 409 },
    );
  }

  const targetServer = getChinaServer(
    cleanNumber(mergedForLookup.chinaServerId),
    clean(mergedForLookup.chinaServerName),
  );
  const identityChanged = Boolean(
    existing &&
      (riotIdKey(existing.riotName, existing.riotTag) !==
        riotIdKey(mergedForLookup.riotName, mergedForLookup.riotTag) ||
        existing.chinaServerId !== targetServer.id),
  );

  const updateProfile = (database: Pick<Prisma.TransactionClient, "accountProfile">) =>
    database.accountProfile.update({
    where: {
      userId: account.id,
    },
    data: {
      displayName: body.displayName === undefined ? undefined : clean(body.displayName),
      riotName: body.riotName === undefined ? undefined : normalizeRiotPart(body.riotName),
      riotTag: body.riotTag === undefined ? undefined : normalizeRiotTag(body.riotTag),
      chinaServerId: lzyumi ? lzyumi.chinaServerId : undefined,
      chinaServerName: lzyumi ? lzyumi.chinaServerName : undefined,
      openId:
        lzyumi?.openId ?? (identityChanged ? null : undefined),
      lzyumiVerifiedAt: lzyumi?.lzyumiVerifiedAt,
      lzyumiLastLookupAt:
        lzyumi?.lzyumiLastLookupAt ?? (identityChanged ? null : undefined),
      lzyumiRawProfile:
        lzyumi?.lzyumiRawProfile ?? (identityChanged ? Prisma.JsonNull : undefined),
      lzyumiRecentStat:
        lzyumi?.lzyumiRecentStat ?? (identityChanged ? Prisma.JsonNull : undefined),
      lzyumiRankedGames:
        lzyumi?.lzyumiRankedGames ?? (identityChanged ? Prisma.JsonNull : undefined),
      kookUsername: body.kookUsername === undefined ? undefined : clean(body.kookUsername),
      wechatId: body.wechatId === undefined ? undefined : clean(body.wechatId) || null,
      primaryRole: body.primaryRole === undefined ? undefined : clean(body.primaryRole),
      secondaryRole: body.secondaryRole === undefined ? undefined : clean(body.secondaryRole) || null,
      currentRank:
        lzyumi?.currentRank ?? (identityChanged ? null : undefined),
      nationality: body.nationality === undefined ? undefined : clean(body.nationality) || null,
      timezone: body.timezone === undefined ? undefined : clean(body.timezone) || null,
      bio: body.bio === undefined ? undefined : clean(body.bio) || null,
      avatarStyle: body.avatarStyle === undefined ? undefined : clean(body.avatarStyle) || "crest",
      avatarUrl: body.avatarUrl === undefined ? undefined : clean(body.avatarUrl) || null,
      bannerUrl: body.bannerUrl === undefined ? undefined : clean(body.bannerUrl) || null,
      dashboardTheme: body.dashboardTheme === undefined ? undefined : clean(body.dashboardTheme) || "crimson",
      championPool: jsonField(body.championPool),
      privacySettings: jsonField(body.privacySettings),
    },
    include: {
      kookVerifications: {
        orderBy: {
          createdAt: "desc",
        },
        take: 1,
      },
    },
    });

  let profile;
  try {
    profile = shouldResolveLzyumi && existing
      ? await prisma.$transaction(async (tx) => {
          await tx.$queryRaw(Prisma.sql`
            SELECT id
            FROM public."AccountProfile"
            WHERE id = ${existing.id}
            FOR UPDATE
          `);
          const currentSnapshotTarget = await tx.accountProfile.findUnique({
            where: { id: existing.id },
            select: lzyumiSnapshotWriteTargetSelect,
          });
          if (
            !currentSnapshotTarget ||
            !isSameLzyumiSnapshotWriteTarget(currentSnapshotTarget, existing)
          ) {
            throw new ConcurrentProfileRefreshError();
          }
          return updateProfile(tx);
        })
      : await updateProfile(prisma);
  } catch (error) {
    if (error instanceof ConcurrentProfileRefreshError) {
      return NextResponse.json(
        { message: "A newer profile snapshot or Riot identity is already stored.", code: "CONCURRENT_REFRESH" },
        { status: 409 },
      );
    }
    throw error;
  }

  if (profile.verificationStatus === "VERIFIED" && profile.accountStatus === "ACTIVE") {
    await syncPlayerForProfile(profile);
  }

  const responseProfile = await prisma.accountProfile.findUnique({
    where: { id: profile.id },
    select: accountSettingsProfileSelect,
  });

  return NextResponse.json({
    profile: responseProfile ? toSettingsProfileDto(responseProfile) : null,
  });
}
