import { prisma } from "@/lib/prisma";

// Only trusted server callers can supply an override. A Hub request always
// uses the signed-in profile's linked participant identity.
export async function completedReportReceipt(sessionId: string, reporterKookUserId: string, adminOverride = false) {
  if (!sessionId || (!adminOverride && !reporterKookUserId)) return null;
  const session = await prisma.inhouseSession.findFirst({
    where: {
      id: sessionId,
      status: "COMPLETED",
      ...(adminOverride ? {} : { players: { some: { kookUserId: reporterKookUserId } } }),
    },
    select: { id: true, gameLabel: true, matchId: true, matchGameId: true, lzyumiGameId: true },
  });
  if (!session) return null;
  return {
    ok: true,
    status: "ALREADY_REPORTED",
    reply: `${session.gameLabel ?? "This inhouse"} has already been reported.`,
    sessionId: session.id,
    matchId: session.matchId,
    matchGameId: session.matchGameId,
    lzyumiGameId: session.lzyumiGameId,
  };
}
