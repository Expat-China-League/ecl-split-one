import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAccountFromRequest } from "@/lib/account-auth";
import { refreshAccountProfileStats } from "@/lib/account-stats-refresh";
import { verifiedDeadline } from "@/lib/verified-refresh-budget";
import { allowsProfileRefresh, unsupportedRead } from "@/lib/verified-facts-policy";

export const maxDuration = 120;

export async function POST(request: Request) {
  const deadline = verifiedDeadline();
  const account = await getAccountFromRequest(request);

  if (!account) {
    return NextResponse.json({ message: "Not authenticated" }, { status: 401 });
  }
  if (!allowsProfileRefresh()) return unsupportedRead();

  const profile = await prisma.accountProfile.findUnique({
    where: { userId: account.id },
    select: {
      id: true,
      openId: true,
      chinaServerId: true,
      riotName: true,
      riotTag: true,
      lzyumiLastLookupAt: true,
    },
  });

  if (!profile?.chinaServerId || !profile.riotName) {
    return NextResponse.json(
      { message: "No ecl.gg profile on file. Please re-verify your account." },
      { status: 400 },
    );
  }

  try {
    const result = await refreshAccountProfileStats(profile, { deadline, signal: request.signal });
    if (!result.ok) {
      return NextResponse.json(
        { message: result.message },
        { status: 502 },
      );
    }

    return NextResponse.json(result);
  } catch (err) {
    console.error("refresh-stats error:", err);
    return NextResponse.json(
      { message: "Failed to fetch stats from ecl.gg." },
      { status: 502 },
    );
  }
}
