import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { lzyumiSnapshotWriteWhere } from "@/lib/lzyumi-snapshot-write";
import { allowsCompatibilityRead } from "@/lib/verified-facts-policy";
import {
  canStartVerifiedRead, DeferredVerifiedRead, VERIFIED_READ_BUDGET_MS, verifiedDeadline,
} from "@/lib/verified-refresh-budget";
import {
  LZYUMI_REFRESH_INTERVAL_MS,
  refreshAccountProfileStats,
} from "@/lib/account-stats-refresh";
import { hasKookAdminNotifier, notifyKookAdmins } from "@/lib/kook-notifier";
import { prisma } from "@/lib/prisma";

const INACTIVE_AFTER_DAYS = 90;
const MAX_ATTEMPTS_BEFORE_NOTIFY = 3;
const RETRY_DELAY_MS = 1000 * 60 * 60 * 6;

type RefreshProfile = {
  id: string;
  displayName: string;
  riotName: string;
  riotTag: string;
  openId: string | null;
  chinaServerId: number | null;
  lzyumiLastLookupAt: Date | null;
};

function cutoffDate(days: number) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

function addMs(ms: number) {
  return new Date(Date.now() + ms);
}

function riotId(profile: Pick<RefreshProfile, "riotName" | "riotTag">) {
  return profile.riotTag ? `${profile.riotName}#${profile.riotTag}` : profile.riotName;
}

function truncateError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error || "Unknown refresh error.");
  return message.slice(0, 1000);
}

function staleSnapshot(staleBefore: Date): Prisma.AccountProfileWhereInput {
  return { OR: [{ lzyumiLastLookupAt: null }, { lzyumiLastLookupAt: { lt: staleBefore } }] };
}

function activeProfileWhere(staleBefore: Date, now: Date): Prisma.AccountProfileWhereInput {
  const activeAfter = cutoffDate(INACTIVE_AFTER_DAYS);

  return {
    accountStatus: "ACTIVE",
    verificationStatus: "VERIFIED",
    riotName: { not: "" },
    chinaServerId: { not: null },
    OR: [
      { createdAt: { gte: activeAfter } },
      { updatedAt: { gte: activeAfter } },
      { lzyumiLastLookupAt: { gte: activeAfter } },
      { lzyumiLastLookupAt: null },
      {
        lzyumiRefreshQueue: {
          is: {
            lastSuccessAt: { gte: activeAfter },
          },
        },
      },
    ],
    // Pending and failed work is already scheduled. The consumer claims it
    // when due. Rediscovery must never move a retry or lease ahead of time.
    AND: [
      staleSnapshot(staleBefore),
      {
        OR: [
          { lzyumiRefreshQueue: { is: null } },
          { lzyumiRefreshQueue: { is: { status: "SUCCEEDED", nextAttemptAt: { lte: now } } } },
        ],
      },
    ],
  };
}

export async function enqueueDueLzyumiRefreshes(limit: number) {
  const nextAttemptAt = new Date();
  const staleBefore = new Date(nextAttemptAt.getTime() - LZYUMI_REFRESH_INTERVAL_MS);
  const profiles = await prisma.accountProfile.findMany({
    where: activeProfileWhere(staleBefore, nextAttemptAt),
    orderBy: [
      { lzyumiLastLookupAt: "asc" },
      { updatedAt: "asc" },
      { createdAt: "asc" },
    ],
    take: limit,
    select: {
      id: true,
    },
  });

  const profileIds = profiles.map((profile) => profile.id);
  const [updated, created] = await prisma.$transaction([
    prisma.lzyumiRefreshQueue.updateMany({
      where: {
        profileId: { in: profileIds },
        // Recheck after discovery in case another scheduler has already run.
        status: "SUCCEEDED",
        nextAttemptAt: { lte: nextAttemptAt },
        profile: { is: staleSnapshot(staleBefore) },
      },
      data: {
        status: "PENDING",
        nextAttemptAt,
      },
    }),
    prisma.lzyumiRefreshQueue.createMany({
      data: profileIds.map((profileId) => ({
        profileId,
        status: "PENDING",
        nextAttemptAt,
      })),
      skipDuplicates: true,
    }),
  ]);

  return updated.count + created.count;
}

async function nextQueuedProfiles(limit: number, verified: boolean) {
  await prisma.lzyumiRefreshQueue.updateMany({
    where: {
      status: "PROCESSING",
      lastAttemptAt: {
        lt: new Date(Date.now() - 30 * 60 * 1000),
      },
    },
    data: {
      status: "PENDING",
      nextAttemptAt: new Date(),
    },
  });

  const now = new Date();
  const due = (statuses: string[], take: number) => prisma.lzyumiRefreshQueue.findMany({
    where: {
      status: { in: statuses },
      nextAttemptAt: { lte: now },
      profile: {
        accountStatus: "ACTIVE",
        verificationStatus: "VERIFIED",
        riotName: { not: "" },
        chinaServerId: { not: null },
      },
    },
    orderBy: [
      { nextAttemptAt: "asc" },
      { updatedAt: "asc" },
      { id: "asc" },
    ],
    take,
    include: {
      profile: {
        select: {
          id: true,
          displayName: true,
          riotName: true,
          riotTag: true,
          openId: true,
          chinaServerId: true,
          lzyumiLastLookupAt: true,
        },
      },
    },
  });

  // The legacy reader cannot continue paired work. Give a due continuation
  // one turn ahead of the backlog while its receipt can still be fresh.
  if (!verified) return due(["PENDING", "FAILED"], limit);
  const priority = await due(["WAITING", "VERIFYING"], limit);
  if (priority.length >= limit) return priority;
  const ordinary = await due(["PENDING", "FAILED", "DEFERRED"], limit - priority.length);
  return priority.concat(ordinary);
}

async function notifyFailedRefresh(profile: RefreshProfile, errorMessage: string, attempts: number) {
  await notifyKookAdmins(
    [
      "**ecl.gg stat refresh failed 3 times**",
      `**Player:** ${profile.displayName}`,
      `**Riot ID:** ${riotId(profile)}`,
      `**Profile ID:** ${profile.id}`,
      `**Attempts:** ${attempts}`,
      "",
      errorMessage,
    ].join("\n"),
  );
}

// The same logical attempt must recover the same two receipts, even if a
// process died after sending a POST. Only a terminal outcome or changed
// binding/version starts a new intent. The service receives an opaque digest.
export function verifiedAttemptKey(row: {
  id: string; attemptCount: number; lastSuccessAt: Date | null; profile: RefreshProfile;
}) {
  const p = row.profile;
  return createHash("sha256").update(JSON.stringify([
    "scheduled-v1", row.id, row.attemptCount, row.lastSuccessAt,
    p.id, p.openId, p.chinaServerId, p.riotName, p.riotTag, p.lzyumiLastLookupAt,
  ])).digest("hex");
}

export async function processLzyumiRefreshQueue(limit: number, deadline = verifiedDeadline(), signal?: AbortSignal) {
  const verified = process.env.ECL_FACTS_SCHEDULED_SOURCE === "verified";
  const rows = await nextQueuedProfiles(limit, verified);
  const results = [];

  for (const row of rows) {
    if (verified && !canStartVerifiedRead(deadline, signal)) break;
    const claimStartedAt = new Date();
    const status = verified ? "VERIFYING" : "PROCESSING";
    const profile = row.profile;
    const target = { ...lzyumiSnapshotWriteWhere(profile), accountStatus: "ACTIVE", verificationStatus: "VERIFIED" } as const;
    // A manual refresh may have completed while a retry was waiting.
    if (verified && profile.lzyumiLastLookupAt
      && profile.lzyumiLastLookupAt.getTime() >= Date.now() - LZYUMI_REFRESH_INTERVAL_MS) {
      const skipped = await prisma.lzyumiRefreshQueue.updateMany({
        where: { id: row.id, status: row.status, updatedAt: row.updatedAt, profile: { is: target } },
        data: {
          status: "SUCCEEDED", lastSuccessAt: profile.lzyumiLastLookupAt,
          nextAttemptAt: new Date(profile.lzyumiLastLookupAt.getTime() + LZYUMI_REFRESH_INTERVAL_MS),
          attemptCount: 0, lastError: null, notifiedAt: null,
        },
      });
      if (skipped.count === 1) results.push({
        ok: true, skipped: true, reason: "already-fresh", profileId: profile.id,
        displayName: profile.displayName, riotId: riotId(profile),
      });
      continue;
    }
    const claimed = await prisma.lzyumiRefreshQueue.updateMany({
      where: {
        id: row.id,
        status: row.status,
        updatedAt: row.updatedAt,
        ...(verified && { profile: { is: target } }),
      },
      data: {
        status,
        lastAttemptAt: claimStartedAt,
        // Persist a reclaim point before any request, including the first POST.
        ...(verified && { nextAttemptAt: new Date(claimStartedAt.getTime() + VERIFIED_READ_BUDGET_MS + 10_000) }),
      },
    });
    if (claimed.count !== 1) continue;

    const claim = { id: row.id, status, lastAttemptAt: claimStartedAt };
    // A repeated deferral joins the normal queue by due time. Do not let a
    // single slow player monopolize a batch of one.
    const waiting = row.status === "PENDING" || row.status === "FAILED" ? "WAITING" : "DEFERRED";
    try {
      const result = await refreshAccountProfileStats(profile, verified ? {
        deadline, signal, attempt: { id: row.id, startedAt: claimStartedAt, key: verifiedAttemptKey(row) },
      } : {});

      if (!result.ok) {
        throw new Error(result.message);
      }

      if (verified && result.skipped) {
        // No write was confirmed. Let the next scan check the current identity
        // and observation before deciding whether any work is still needed.
        const released = await prisma.lzyumiRefreshQueue.updateMany({
          where: claim, data: { status: waiting, nextAttemptAt: new Date() },
        });
        if (released.count === 1) results.push({ ...result, displayName: profile.displayName, riotId: riotId(profile) });
        continue;
      }
      const completed = await prisma.lzyumiRefreshQueue.updateMany({
        where: claim,
        data: {
          status: "SUCCEEDED",
          attemptCount: 0,
          nextAttemptAt: addMs(LZYUMI_REFRESH_INTERVAL_MS),
          lastSuccessAt: new Date(),
          lastError: null,
          notifiedAt: null,
        },
      });

      if (completed.count !== 1) continue;
      results.push({
        ...result,
        displayName: row.profile.displayName,
        riotId: riotId(row.profile),
      });
    } catch (error) {
      if (verified && error instanceof DeferredVerifiedRead) {
        const saved = await prisma.lzyumiRefreshQueue.updateMany({
          where: claim, data: { status: waiting, nextAttemptAt: error.retryAt },
        });
        if (saved.count === 1) results.push({
          ok: false, pending: true, profileId: profile.id, displayName: profile.displayName, riotId: riotId(profile),
        });
        continue;
      }
      const attemptCount = row.attemptCount + 1;
      const message = truncateError(error);
      // Keep rehearsal failures visible in the queue without contacting
      // external channels or consuming the notification on a later retry.
      const shouldNotify =
        allowsCompatibilityRead() &&
        hasKookAdminNotifier() &&
        attemptCount >= MAX_ATTEMPTS_BEFORE_NOTIFY &&
        !row.notifiedAt;

      const finalized = await prisma.lzyumiRefreshQueue.updateMany({
        where: verified ? {
          ...claim, profile: { is: target }, nextAttemptAt: { gt: new Date() },
        } : claim,
        data: {
          status: "FAILED",
          attemptCount,
          nextAttemptAt: addMs(RETRY_DELAY_MS),
          lastError: message,
          notifiedAt: shouldNotify ? new Date() : row.notifiedAt,
        },
      });

      if (finalized.count !== 1) {
        // An independent refresh, revocation, or a later claim won the race.
        // Only release our own still-valid claim. The next scan rechecks
        // the target without counting or announcing an obsolete error.
        if (verified) {
          await prisma.lzyumiRefreshQueue.updateMany({
            where: { ...claim, nextAttemptAt: { gt: new Date() } },
            data: { status: "DEFERRED", nextAttemptAt: new Date() },
          });
        }
        continue;
      }
      if (shouldNotify) {
        notifyFailedRefresh(row.profile, message, attemptCount).catch((notifyError) => {
          console.error("KOOK admin refresh failure notification failed:", notifyError);
        });
      }

      results.push({
        ok: false,
        profileId: row.profile.id,
        displayName: row.profile.displayName,
        riotId: riotId(row.profile),
        message,
        attemptCount,
      });
    }
  }

  return results;
}

export async function getLzyumiRefreshQueueSnapshot() {
  const [failed, pending, processing] = await Promise.all([
    prisma.lzyumiRefreshQueue.findMany({
      where: { status: "FAILED" },
      orderBy: [{ attemptCount: "desc" }, { updatedAt: "desc" }],
      take: 10,
      include: {
        profile: {
          select: {
            displayName: true,
            riotName: true,
            riotTag: true,
          },
        },
      },
    }),
    prisma.lzyumiRefreshQueue.count({ where: { status: { in: ["PENDING", "WAITING", "DEFERRED"] } } }),
    prisma.lzyumiRefreshQueue.count({ where: { status: { in: ["PROCESSING", "VERIFYING"] } } }),
  ]);

  return {
    pending,
    processing,
    failed: failed.map((row) => ({
      id: row.id,
      profileId: row.profileId,
      displayName: row.profile.displayName,
      riotId: riotId(row.profile),
      attemptCount: row.attemptCount,
      nextAttemptAt: row.nextAttemptAt,
      lastAttemptAt: row.lastAttemptAt,
      lastError: row.lastError,
      notifiedAt: row.notifiedAt,
    })),
  };
}
