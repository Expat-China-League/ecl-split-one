import "server-only";
import { randomUUID } from "node:crypto";
import client from "@/report-engine/verified-facts.cjs";
import { resolveLzyumiSnapshotRefresh } from "@/lib/lzyumi-snapshot";
import type { LzyumiSnapshotWriteTarget } from "@/lib/lzyumi-snapshot-write";

// Only call for an authorized refresh of an already bound account.
export async function readVerifiedReplacement(profile: LzyumiSnapshotWriteTarget) {
  if (!profile.chinaServerId || !profile.openId) return null;
  const { id, riotName, riotTag, openId, chinaServerId } = profile;
  const result = await client.verifiedWriter()({
    id: randomUUID(),
    leaseExpiresAt: new Date(Date.now() + 30_000).toISOString(),
    target: {
      profileId: id, riotName, riotTag, openId, chinaServerId,
      expectedLastLookupAt: profile.lzyumiLastLookupAt?.toISOString() ?? null,
    },
  });
  const replacement = resolveLzyumiSnapshotRefresh({
    rawProfile: null, rankedGames: null, recentStat: null, lastLookupAt: profile.lzyumiLastLookupAt,
  }, {
    profileResponse: {
      ...result.profile,
      battleInfo: {
        ...result.profile.battleInfo,
        nameInfoNew: result.resolvedRiotId,
        openId: result.openId,
        areaId: result.areaId,
      },
    },
    soloResponse: result.queues.SOLO_DUO.value,
    flexResponse: result.queues.FLEX.value,
    recentStat: { status: "unavailable", reason: "network-rejected" },
    riotName, riotTag, areaId: chinaServerId, existingOpenId: openId, fetchedAt: new Date(result.observedAt),
  });
  return replacement.status === "accepted" ? replacement : null;
}
