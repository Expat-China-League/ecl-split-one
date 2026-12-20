import { privateProfileJson, rejectForeignProfileRequest } from "@/lib/private-profile-response";
import { adminAuthorizationFailure, authorizeAdminRequest } from "@/lib/admin-session";
import { getLzyumiRefreshQueueSnapshot } from "@/lib/lzyumi-refresh-queue";
import { prisma } from "@/lib/prisma";
import { allowsProfileRefresh, unsupportedRead } from "@/lib/verified-facts-policy";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const rejected = rejectForeignProfileRequest(request);
  if (rejected) return rejected;
  const authorization = await authorizeAdminRequest(request);
  if (!authorization.ok) return adminAuthorizationFailure(authorization);

  try {
    const queue = await getLzyumiRefreshQueueSnapshot();
    return privateProfileJson(queue);
  } catch {
    return privateProfileJson({ error: "Failed to load ECL.GG refresh queue." }, 500);
  }
}

export async function POST(request: Request) {
  const authorization = await authorizeAdminRequest(request, { mutation: true });
  if (!authorization.ok) return adminAuthorizationFailure(authorization);
  if (!allowsProfileRefresh()) return unsupportedRead();

  try {
    const result = await prisma.lzyumiRefreshQueue.updateMany({
      where: {
        status: "FAILED",
      },
      data: {
        status: "PENDING",
        nextAttemptAt: new Date(),
      },
    });
    const queue = await getLzyumiRefreshQueueSnapshot();

    return privateProfileJson({
      ok: true,
      retried: result.count,
      queue,
    });
  } catch {
    return privateProfileJson({ error: "Failed to retry ECL.GG refresh queue." }, 500);
  }
}
