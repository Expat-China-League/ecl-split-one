import { privateProfileJson, rejectForeignProfileRequest } from "@/lib/private-profile-response";
import { getAccountFromRequest } from "@/lib/account-auth";
import { prisma } from "@/lib/prisma";

export async function GET(request: Request) {
  const rejected = rejectForeignProfileRequest(request);
  if (rejected) return rejected;
  const account = await getAccountFromRequest(request);

  if (!account) {
    return privateProfileJson({ message: "Not authenticated" }, 401);
  }

  const profile = await prisma.accountProfile.findUnique({
    where: { userId: account.id },
    select: {
      id: true,
      accountStatus: true,
      verificationStatus: true,
    },
  });

  return privateProfileJson({ profile });
}
