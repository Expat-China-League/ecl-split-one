import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { allowsCompatibilityRead, unsupportedRead } from "@/lib/verified-facts-policy";

export const dynamic = "force-dynamic";

const STALE_HOURS = 12;

function unauthorized(request: NextRequest) {
  const secret = request.headers.get("x-ecl-kook-secret");
  return !process.env.ECL_KOOK_BOT_SECRET || secret !== process.env.ECL_KOOK_BOT_SECRET;
}

export async function GET(request: NextRequest) {
  if (unauthorized(request)) {
    return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
  }
  if (!allowsCompatibilityRead()) return unsupportedRead();

  const staleBefore = new Date(Date.now() - STALE_HOURS * 60 * 60 * 1000);

  const profiles = await prisma.accountProfile.findMany({
    where: {
      accountStatus: "ACTIVE",
      verificationStatus: "VERIFIED",
      riotName: { not: "" },
      chinaServerId: { not: null },
      OR: [
        { lzyumiRawProfile: { equals: Prisma.JsonNull } },
        { lzyumiLastLookupAt: null },
        { lzyumiLastLookupAt: { lt: staleBefore } },
      ],
    },
    orderBy: [
      { lzyumiRawProfile: "asc" },   // null first (new players)
      { lzyumiLastLookupAt: "asc" },
    ],
    select: {
      id: true,
      displayName: true,
      riotName: true,
      riotTag: true,
      chinaServerId: true,
      lzyumiLastLookupAt: true,
    },
  });

  return NextResponse.json({ profiles, count: profiles.length });
}
