import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  orderedLzyumiRefreshPermitLockKeys,
  readLzyumiRefreshPermitPolicySettings,
} from "@/lib/lzyumi-refresh-permit-runtime";
import { evaluateLzyumiRefreshPermitIssue } from "@/lib/lzyumi-refresh-permit";
import { shouldRefreshLzyumiSnapshots } from "@/lib/lzyumi-snapshot";
import {
  isLzyumiOwnerWorkerRefreshEnabled,
  LzyumiViewerRefreshConfigurationError,
  orderedLzyumiViewerRefreshLockKeys,
  type EnqueueLzyumiViewerRefreshResult,
  type InspectLzyumiViewerRefreshResult,
  type LzyumiViewerRefreshJobStatusResult,
} from "@/lib/lzyumi-viewer-refresh-runtime";

type RefreshEnvironment = Readonly<Record<string, string | undefined>>;

export function readLzyumiOwnerRefreshPolicy(environment?: RefreshEnvironment) {
  if (!isLzyumiOwnerWorkerRefreshEnabled(environment)) {
    throw new LzyumiViewerRefreshConfigurationError("Owner worker refresh is not enabled.");
  }

  const settings = environment ?? process.env;
  const raw = settings.LZYUMI_VIEWER_REFRESH_MAX_PENDING_JOBS?.trim() ?? "";
  const maxPendingJobs = Number(raw);
  if (!raw || !Number.isSafeInteger(maxPendingJobs) || maxPendingJobs <= 0) {
    throw new LzyumiViewerRefreshConfigurationError(
      "LZYUMI_VIEWER_REFRESH_MAX_PENDING_JOBS must be configured as a positive safe integer.",
    );
  }

  return {
    permit: readLzyumiRefreshPermitPolicySettings(settings),
    maxPendingJobs,
  };
}

type OwnerPolicy = ReturnType<typeof readLzyumiOwnerRefreshPolicy>;

const ownerTargetSelect = {
  id: true,
  accountStatus: true,
  verificationStatus: true,
  riotName: true,
  riotTag: true,
  chinaServerId: true,
  openId: true,
  lzyumiRawProfile: true,
  lzyumiRankedGames: true,
  lzyumiLastLookupAt: true,
} satisfies Prisma.AccountProfileSelect;

type OwnerTarget = Prisma.AccountProfileGetPayload<{ select: typeof ownerTargetSelect }>;
type OwnerRefreshDatabase = Pick<Prisma.TransactionClient, "accountProfile" | "$queryRaw">;

type ActiveJob = {
  id: string;
  status: "PENDING" | "PROCESSING";
  owner_requested: boolean;
};

type OwnerRefreshDecision =
  | { status: "allowed"; queuedViewerJobId: string | null }
  | { status: "deduplicated"; jobId: string; jobStatus: "PENDING" | "PROCESSING" }
  | { status: "rejected"; code: string; retryAt: Date | null };

async function evaluateOwnerRefresh({
  transaction,
  target,
  policy,
  now,
}: {
  transaction: OwnerRefreshDatabase;
  target: OwnerTarget;
  policy: OwnerPolicy;
  now: Date;
}): Promise<OwnerRefreshDecision> {
  const targetId = target.id;
  const permitInput = {
    now,
    requesterProfileId: targetId,
    target: {
      profileId: targetId,
      active: target.accountStatus === "ACTIVE",
      verified: target.verificationStatus === "VERIFIED",
      riotName: target.riotName,
      riotTag: target.riotTag,
      chinaServerId: target.chinaServerId,
      openId: target.openId,
      snapshotIsStale: shouldRefreshLzyumiSnapshots(
        target.lzyumiRawProfile,
        target.lzyumiRankedGames,
        target.lzyumiLastLookupAt,
        now.getTime(),
      ),
    },
    lastProfilePermitIssuedAt: null,
    lastRequesterPermitIssuedAt: null,
    requesterPermitCountInWindow: 0,
    oldestRequesterPermitInWindowAt: null,
  };

  const eligible = evaluateLzyumiRefreshPermitIssue(permitInput, policy.permit);
  if (eligible.status === "rejected") return eligible;

  const activeJobs = await transaction.$queryRaw<ActiveJob[]>(Prisma.sql`
    SELECT id, status, requester_profile_id = target_profile_id AS owner_requested
    FROM public.lzyumi_viewer_refresh_jobs
    WHERE target_profile_id = ${targetId}
      AND status IN ('PENDING', 'PROCESSING')
    LIMIT 1
  `);
  const active = activeJobs[0];
  if (active && (active.owner_requested || active.status === "PROCESSING")) {
    return { status: "deduplicated", jobId: active.id, jobStatus: active.status };
  }

  const windowStart = new Date(now.getTime() - policy.permit.requesterWindowMs);
  const [targetRows, requesterRows, pendingRows] = await Promise.all([
    transaction.$queryRaw<Array<{ latest: Date | null }>>(Prisma.sql`
      SELECT MAX(issued_at) AS latest
      FROM (
        SELECT MAX(issued_at) AS issued_at
        FROM public.lzyumi_refresh_permits
        WHERE target_profile_id = ${targetId}
        UNION ALL
        SELECT MAX(COALESCE(attempted_at, requested_at)) AS issued_at
        FROM public.lzyumi_viewer_refresh_jobs
        WHERE target_profile_id = ${targetId}
          AND requester_profile_id = target_profile_id
      ) AS owner_attempts
    `),
    transaction.$queryRaw<Array<{ count: bigint; oldest: Date | null; latest: Date | null }>>(Prisma.sql`
      SELECT COUNT(*)::bigint AS count, MIN(issued_at) AS oldest, MAX(issued_at) AS latest
      FROM (
        SELECT issued_at
        FROM public.lzyumi_refresh_permits
        WHERE requester_profile_id = ${targetId}
          AND issued_at >= ${windowStart}
        UNION ALL
        SELECT COALESCE(attempted_at, requested_at) AS issued_at
        FROM public.lzyumi_viewer_refresh_jobs
        WHERE requester_profile_id = ${targetId}
          AND requester_profile_id = target_profile_id
          AND COALESCE(attempted_at, requested_at) >= ${windowStart}
      ) AS owner_attempts
    `),
    transaction.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
      SELECT COUNT(*)::bigint AS count
      FROM public.lzyumi_viewer_refresh_jobs
      WHERE status IN ('PENDING', 'PROCESSING')
        AND requester_profile_id = target_profile_id
    `),
  ]);

  const requestWindow = requesterRows[0];
  const decision = evaluateLzyumiRefreshPermitIssue({
    ...permitInput,
    lastProfilePermitIssuedAt: targetRows[0]?.latest ?? null,
    lastRequesterPermitIssuedAt: requestWindow?.latest ?? null,
    requesterPermitCountInWindow: Number(requestWindow?.count ?? BigInt(0)),
    oldestRequesterPermitInWindowAt: requestWindow?.oldest ?? null,
  }, policy.permit);

  if (decision.status === "rejected") {
    return {
      ...decision,
      code: decision.code === "PROFILE_COOLDOWN" ? "TARGET_COOLDOWN" : decision.code,
    };
  }
  if (Number(pendingRows[0]?.count ?? BigInt(0)) >= policy.maxPendingJobs) {
    return { status: "rejected", code: "QUEUE_FULL", retryAt: null };
  }
  return { status: "allowed", queuedViewerJobId: active?.id ?? null };
}

const transactionPolicy = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  maxWait: 10_000,
  timeout: 15_000,
};

export async function inspectLzyumiOwnerRefresh({
  requesterUserId,
  policy,
  now = new Date(),
  database = prisma,
}: {
  requesterUserId: string;
  policy: OwnerPolicy;
  now?: Date;
  database?: typeof prisma;
}): Promise<InspectLzyumiViewerRefreshResult> {
  return database.$transaction(async (transaction): Promise<InspectLzyumiViewerRefreshResult> => {
    const target = await transaction.accountProfile.findUnique({
      where: { userId: requesterUserId },
      select: ownerTargetSelect,
    });
    if (!target) return { status: "rejected", code: "REQUESTER_UNAVAILABLE", retryAt: null };

    const decision = await evaluateOwnerRefresh({ transaction, target, policy, now });
    if (decision.status === "allowed") return { status: "ready", targetProfileId: target.id };
    if (decision.status === "deduplicated") {
      return {
        status: "active",
        jobId: decision.jobId,
        targetProfileId: target.id,
        jobStatus: decision.jobStatus,
      };
    }
    return decision;
  }, transactionPolicy);
}

export async function enqueueLzyumiOwnerRefresh({
  requesterUserId,
  policy,
  now = new Date(),
  database = prisma,
}: {
  requesterUserId: string;
  policy: OwnerPolicy;
  now?: Date;
  database?: typeof prisma;
}): Promise<EnqueueLzyumiViewerRefreshResult> {
  const owner = await database.accountProfile.findUnique({
    where: { userId: requesterUserId },
    select: { id: true },
  });
  if (!owner) return { status: "rejected", code: "REQUESTER_UNAVAILABLE", retryAt: null };

  return database.$transaction(async (transaction): Promise<EnqueueLzyumiViewerRefreshResult> => {
    const lockKeys = [
      ...orderedLzyumiRefreshPermitLockKeys(owner.id, owner.id),
      ...orderedLzyumiViewerRefreshLockKeys(owner.id, owner.id),
    ].sort();
    for (const key of lockKeys) {
      await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
    }

    const target = await transaction.accountProfile.findUnique({
      where: { userId: requesterUserId },
      select: ownerTargetSelect,
    });
    if (!target || target.id !== owner.id) {
      return { status: "rejected", code: "REQUESTER_UNAVAILABLE", retryAt: null };
    }

    const decision = await evaluateOwnerRefresh({ transaction, target, policy, now });
    if (decision.status === "rejected") return decision;
    if (decision.status === "deduplicated") {
      return {
        status: "deduplicated",
        jobId: decision.jobId,
        targetProfileId: target.id,
        jobStatus: decision.jobStatus,
      };
    }

    if (decision.queuedViewerJobId) {
      // Preserve the original viewer request and its pressure counters. The queue
      // lock prevents it from being claimed while the owner request takes its place.
      const cancelled = await transaction.$executeRaw(Prisma.sql`
        UPDATE public.lzyumi_viewer_refresh_jobs
        SET status = 'CANCELLED'::public."LzyumiViewerRefreshJobStatus",
            terminal_code = 'SNAPSHOT_SUPERSEDED'::public."LzyumiViewerRefreshTerminalCode",
            completed_at = ${now},
            updated_at = ${now}
        WHERE id = ${decision.queuedViewerJobId}::uuid
          AND target_profile_id = ${target.id}
          AND requester_profile_id <> target_profile_id
          AND status = 'PENDING'::public."LzyumiViewerRefreshJobStatus"
          AND attempt_count = 0
      `);
      if (cancelled !== 1) throw new Error("Pending viewer refresh could not be cancelled.");
    }

    const jobId = randomUUID();
    await transaction.$executeRaw(Prisma.sql`
      INSERT INTO public.lzyumi_viewer_refresh_jobs (
        id, requester_profile_id, target_profile_id, owner_requested, requested_at, updated_at
      ) VALUES (
        ${jobId}::uuid, ${target.id}, ${target.id}, true, ${now}, ${now}
      )
    `);

    return { status: "queued", jobId, targetProfileId: target.id, jobStatus: "PENDING" };
  }, transactionPolicy);
}

export async function readLzyumiOwnerRefreshJobStatus({
  requesterUserId,
  jobId,
  database = prisma,
}: {
  requesterUserId: string;
  jobId: string;
  database?: typeof prisma;
}): Promise<LzyumiViewerRefreshJobStatusResult> {
  const owner = await database.accountProfile.findUnique({
    where: { userId: requesterUserId },
    select: { id: true, accountStatus: true, verificationStatus: true },
  });
  if (!owner) return { status: "rejected", code: "REQUESTER_UNAVAILABLE" };
  if (owner.accountStatus !== "ACTIVE" || owner.verificationStatus !== "VERIFIED") {
    return { status: "rejected", code: "REQUESTER_INELIGIBLE" };
  }

  const job = await database.lzyumiViewerRefreshJob.findUnique({
    where: { id: jobId, targetProfileId: owner.id },
    select: { id: true, targetProfileId: true, status: true, terminalCode: true },
  });
  if (!job) return { status: "rejected", code: "JOB_UNAVAILABLE" };

  return {
    status: "found",
    jobId: job.id,
    targetProfileId: job.targetProfileId,
    jobStatus: job.status,
    terminalCode: job.terminalCode,
  };
}
