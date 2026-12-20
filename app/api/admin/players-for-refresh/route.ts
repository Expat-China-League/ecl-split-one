import { privateProfileJson, rejectForeignProfileRequest } from "@/lib/private-profile-response";
import { adminAuthorizationFailure, authorizeAdminRequest } from "@/lib/admin-session";
import { prisma } from "@/lib/prisma";
import { allowsCompatibilityRead, unsupportedRead } from "@/lib/verified-facts-policy";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const rejected = rejectForeignProfileRequest(request);
  if (rejected) return rejected;
  const authorization = await authorizeAdminRequest(request);
  if (!authorization.ok) return adminAuthorizationFailure(authorization);
  if (!allowsCompatibilityRead()) return unsupportedRead();

  const profiles = await prisma.accountProfile.findMany({
    where: {
      accountStatus: "ACTIVE",
      verificationStatus: "VERIFIED",
      riotName: { not: "" },
      chinaServerId: { not: null },
    },
    orderBy: { lzyumiLastLookupAt: "asc" },
    take: 100,
    select: {
      id: true,
      displayName: true,
      riotName: true,
      riotTag: true,
      chinaServerId: true,
      lzyumiLastLookupAt: true,
    },
  });

  return privateProfileJson({ profiles });
}
