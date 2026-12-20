import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";

import { refreshAccountProfileStats } from "@/lib/account-stats-refresh";
import { adminAuthorizationFailure, authorizeAdminRequest } from "@/lib/admin-session";
import { prisma } from "@/lib/prisma";
import { canStartVerifiedRead, verifiedDeadline } from "@/lib/verified-refresh-budget";
import { allowsProfileRefresh, unsupportedRead } from "@/lib/verified-facts-policy";

export const dynamic = "force-dynamic";
export const maxDuration = 120;
export const preferredRegion = ["sin1", "hkg1", "nrt1", "icn1"];

type RefreshRequestBody = {
  limit?: unknown;
  profileId?: unknown;
};

function parseLimit(value: unknown) {
  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed <= 0) {
    return 50;
  }

  return Math.min(parsed, 100);
}

export async function POST(request: Request) {
  const authorization = await authorizeAdminRequest(request, { mutation: true });
  if (!authorization.ok) return adminAuthorizationFailure(authorization);
  if (!allowsProfileRefresh()) return unsupportedRead();

  let body: RefreshRequestBody = {};

  try {
    body = (await request.json()) as RefreshRequestBody;
  } catch {
    body = {};
  }

  const deadline = verifiedDeadline();
  const verified = process.env.ECL_FACTS_SCHEDULED_SOURCE === "verified";
  const profileId = typeof body.profileId === "string" ? body.profileId : null;
  const limit = parseLimit(body.limit);

  const profiles = await prisma.accountProfile.findMany({
    where: profileId
      ? { id: profileId }
      : {
          accountStatus: "ACTIVE",
          verificationStatus: "VERIFIED",
          riotName: { not: "" },
          chinaServerId: { not: null },
        },
    orderBy: { updatedAt: "asc" },
    take: profileId ? 1 : limit,
    select: {
      id: true,
      displayName: true,
      riotName: true,
      riotTag: true,
      openId: true,
      chinaServerId: true,
      lzyumiLastLookupAt: true,
    },
  });

  const results = [];

  for (const profile of profiles) {
    if (verified && !canStartVerifiedRead(deadline, request.signal)) break;
    const result = await refreshAccountProfileStats(profile, { deadline, signal: request.signal });
    results.push({
      displayName: profile.displayName,
      riotName: profile.riotName,
      ...result,
    });

    revalidatePath(`/hub/players/${profile.id}`);
  }

  revalidatePath("/hub/me");
  revalidatePath("/hub/players");
  revalidatePath("/hub/leaderboard");

  const failed = results.filter((result) => !result.ok).length;
  const skipped = results.filter(result => result.ok && result.skipped).length;

  return NextResponse.json({
    success: failed === 0 && results.length === profiles.length,
    selected: profiles.length,
    unstarted: profiles.length - results.length,
    refreshed: results.length - failed - skipped,
    skipped,
    failed,
    results,
  });
}
