import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { shouldRefreshLzyumiSnapshots } from "@/lib/lzyumi-snapshot";
import {
  evaluateLzyumiViewerRefreshRequest,
  type LzyumiViewerRefreshPolicy,
  type LzyumiViewerRefreshWindowFacts,
} from "@/lib/lzyumi-viewer-refresh";
import { resolveBooleanFeatureFlag } from "@/lib/feature-flags";

type ViewerRefreshEnvironment = Readonly<Record<string, string | undefined>>;

export function isLzyumiViewerRefreshEnabled(
  environment?: ViewerRefreshEnvironment,
) {
  return resolveBooleanFeatureFlag("lzyumi.viewer-refresh", {
    ...(environment ? { environment } : {}),
    runtime: "web",
  });
}

export function isLzyumiOwnerWorkerRefreshEnabled(
  environment?: ViewerRefreshEnvironment,
) {
  return resolveBooleanFeatureFlag("lzyumi.owner-worker-refresh", {
    ...(environment ? { environment } : {}),
    runtime: "web",
  });
}

export class LzyumiViewerRefreshConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LzyumiViewerRefreshConfigurationError";
  }
}

function positiveInteger(environment: ViewerRefreshEnvironment, name: string) {
  const raw = environment[name]?.trim() ?? "";
  const parsed = Number(raw);
  if (!raw || !Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new LzyumiViewerRefreshConfigurationError(
      `${name} must be configured as a positive safe integer.`,
    );
  }
  return parsed;
}

export function readLzyumiViewerRefreshPolicy(
  environment?: ViewerRefreshEnvironment,
): LzyumiViewerRefreshPolicy {
  if (!isLzyumiViewerRefreshEnabled(environment)) {
    throw new LzyumiViewerRefreshConfigurationError("Viewer refresh is not enabled.");
  }

  const resolvedEnvironment = environment ?? process.env;

  const policy = {
    targetCooldownMs: positiveInteger(
      resolvedEnvironment,
      "LZYUMI_VIEWER_REFRESH_TARGET_COOLDOWN_MS",
    ),
    targetWindowMs: positiveInteger(
      resolvedEnvironment,
      "LZYUMI_VIEWER_REFRESH_TARGET_WINDOW_MS",
    ),
    targetMaxAttemptsPerWindow: positiveInteger(
      resolvedEnvironment,
      "LZYUMI_VIEWER_REFRESH_TARGET_MAX_ATTEMPTS",
    ),
    requesterCooldownMs: positiveInteger(
      resolvedEnvironment,
      "LZYUMI_VIEWER_REFRESH_REQUESTER_COOLDOWN_MS",
    ),
    requesterWindowMs: positiveInteger(
      resolvedEnvironment,
      "LZYUMI_VIEWER_REFRESH_REQUESTER_WINDOW_MS",
    ),
    requesterMaxAttemptsPerWindow: positiveInteger(
      resolvedEnvironment,
      "LZYUMI_VIEWER_REFRESH_REQUESTER_MAX_ATTEMPTS",
    ),
    maxPendingJobs: positiveInteger(
      resolvedEnvironment,
      "LZYUMI_VIEWER_REFRESH_MAX_PENDING_JOBS",
    ),
  } satisfies LzyumiViewerRefreshPolicy;

  if (policy.targetCooldownMs > policy.targetWindowMs) {
    throw new LzyumiViewerRefreshConfigurationError(
      "Target cooldown must not exceed the target window.",
    );
  }
  if (policy.requesterCooldownMs > policy.requesterWindowMs) {
    throw new LzyumiViewerRefreshConfigurationError(
      "Requester cooldown must not exceed the requester window.",
    );
  }
  return policy;
}

export function orderedLzyumiViewerRefreshLockKeys(
  requesterProfileId: string,
  targetProfileId: string,
) {
  return [
    "lzyumi-viewer-refresh:queue",
    `lzyumi-viewer-refresh:requester:${requesterProfileId}`,
    `lzyumi-viewer-refresh:target:${targetProfileId}`,
  ].sort();
}

type WindowRow = {
  count: bigint;
  oldest: Date | null;
  latest: Date | null;
};

type ViewerRefreshReadDatabase = Pick<
  Prisma.TransactionClient,
  "accountProfile" | "$queryRaw"
>;

function windowFacts(row: WindowRow | undefined): LzyumiViewerRefreshWindowFacts {
  return {
    count: Number(row?.count ?? BigInt(0)),
    oldestAt: row?.oldest ?? null,
    latestAt: row?.latest ?? null,
  };
}

export function eligibleViewerRequester(profile: {
  accountStatus: string;
  verificationStatus: string;
  kookId: string | null;
} | undefined) {
  return profile?.accountStatus === "ACTIVE"
    && profile.verificationStatus === "VERIFIED"
    && Boolean(profile.kookId?.trim());
}

const requesterSelect = {
  id: true,
  accountStatus: true,
  verificationStatus: true,
  kookId: true,
} satisfies Prisma.AccountProfileSelect;

const targetSelect = {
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

export type EnqueueLzyumiViewerRefreshResult =
  | {
      status: "queued" | "deduplicated";
      jobId: string;
      targetProfileId: string;
      jobStatus: "PENDING" | "PROCESSING";
    }
  | {
      status: "rejected";
      code: string;
      retryAt: Date | null;
    };

export type InspectLzyumiViewerRefreshResult =
  | {
      status: "ready";
      targetProfileId: string;
    }
  | {
      status: "active";
      jobId: string;
      targetProfileId: string;
      jobStatus: "PENDING" | "PROCESSING";
    }
  | {
      status: "rejected";
      code: string;
      retryAt: Date | null;
    };

export type LzyumiViewerRefreshJobStatusResult =
  | {
      status: "found";
      jobId: string;
      targetProfileId: string;
      jobStatus: "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED" | "SKIPPED" | "CANCELLED";
      terminalCode:
        | "SNAPSHOT_REPLACED"
        | "PROVIDER_UNAVAILABLE"
        | "IDENTITY_MISMATCH"
        | "TARGET_CHANGED"
        | "TARGET_INELIGIBLE"
        | "SNAPSHOT_SUPERSEDED"
        | "LEASE_EXPIRED"
        | "INTERNAL_ERROR"
        | null;
    }
  | {
      status: "rejected";
      code: "REQUESTER_UNAVAILABLE" | "REQUESTER_INELIGIBLE" | "OWNER_PATH_REQUIRED" | "JOB_UNAVAILABLE";
    };

async function evaluateViewerRefreshRequestFromDatabase({
  database,
  requesterProfileId,
  targetProfileId,
  policy,
  now,
}: {
  database: ViewerRefreshReadDatabase;
  requesterProfileId: string;
  targetProfileId: string;
  policy: LzyumiViewerRefreshPolicy;
  now: Date;
}) {
  const [currentRequester, target] = await Promise.all([
    database.accountProfile.findUnique({
      where: { id: requesterProfileId },
      select: requesterSelect,
    }),
    database.accountProfile.findUnique({
      where: { id: targetProfileId },
      select: targetSelect,
    }),
  ]);

  const targetWindowStart = new Date(now.getTime() - policy.targetWindowMs);
  const requesterWindowStart = new Date(now.getTime() - policy.requesterWindowMs);
  const [activeJobs, targetRows, requesterRows, pendingRows] = await Promise.all([
    database.$queryRaw<Array<{ id: string; status: "PENDING" | "PROCESSING" }>>(Prisma.sql`
      SELECT id, status
      FROM public.lzyumi_viewer_refresh_jobs
      WHERE target_profile_id = ${targetProfileId}
        AND status IN ('PENDING', 'PROCESSING')
      ORDER BY requested_at ASC
      LIMIT 1
    `),
    database.$queryRaw<WindowRow[]>(Prisma.sql`
      SELECT
        COUNT(*)::bigint AS count,
        MIN(COALESCE(attempted_at, requested_at)) AS oldest,
        MAX(COALESCE(attempted_at, requested_at)) AS latest
      FROM public.lzyumi_viewer_refresh_jobs
      WHERE target_profile_id = ${targetProfileId}
        AND requester_profile_id <> target_profile_id
        AND COALESCE(attempted_at, requested_at) >= ${targetWindowStart}
    `),
    database.$queryRaw<WindowRow[]>(Prisma.sql`
      SELECT
        COUNT(*)::bigint AS count,
        MIN(COALESCE(attempted_at, requested_at)) AS oldest,
        MAX(COALESCE(attempted_at, requested_at)) AS latest
      FROM public.lzyumi_viewer_refresh_jobs
      WHERE requester_profile_id = ${requesterProfileId}
        AND requester_profile_id <> target_profile_id
        AND COALESCE(attempted_at, requested_at) >= ${requesterWindowStart}
    `),
    database.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
      SELECT COUNT(*)::bigint AS count
      FROM public.lzyumi_viewer_refresh_jobs
      WHERE status IN ('PENDING', 'PROCESSING')
        AND requester_profile_id <> target_profile_id
    `),
  ]);

  const selectedRequester = currentRequester ?? {
    id: "",
    accountStatus: "",
    verificationStatus: "",
    kookId: null,
  };
  const selectedTarget = target ?? {
    id: targetProfileId,
    accountStatus: "",
    verificationStatus: "",
    riotName: "",
    riotTag: "",
    chinaServerId: null,
    openId: null,
    lzyumiRawProfile: null,
    lzyumiRankedGames: null,
    lzyumiLastLookupAt: null,
  };

  return evaluateLzyumiViewerRefreshRequest({
    now,
    requester: {
      profileId: selectedRequester.id || null,
      active: selectedRequester.accountStatus === "ACTIVE",
      verified: selectedRequester.verificationStatus === "VERIFIED",
      hasKookId: Boolean(selectedRequester.kookId?.trim()),
    },
    target: {
      profileId: selectedTarget.id,
      active: selectedTarget.accountStatus === "ACTIVE",
      verified: selectedTarget.verificationStatus === "VERIFIED",
      riotName: selectedTarget.riotName,
      riotTag: selectedTarget.riotTag,
      chinaServerId: selectedTarget.chinaServerId,
      openId: selectedTarget.openId,
      snapshotIsStale: shouldRefreshLzyumiSnapshots(
        selectedTarget.lzyumiRawProfile,
        selectedTarget.lzyumiRankedGames,
        selectedTarget.lzyumiLastLookupAt,
        now.getTime(),
      ),
    },
    activeJob: activeJobs[0] ?? null,
    targetWindow: windowFacts(targetRows[0]),
    requesterWindow: windowFacts(requesterRows[0]),
    pendingJobCount: Number(pendingRows[0]?.count ?? BigInt(0)),
  }, policy);
}

export async function inspectLzyumiViewerRefresh({
  requesterUserId,
  targetProfileId,
  policy,
  now = new Date(),
  database = prisma,
}: {
  requesterUserId: string;
  targetProfileId: string;
  policy: LzyumiViewerRefreshPolicy;
  now?: Date;
  database?: typeof prisma;
}): Promise<InspectLzyumiViewerRefreshResult> {
  const requester = await database.accountProfile.findUnique({
    where: { userId: requesterUserId },
    select: requesterSelect,
  });
  if (!requester) {
    return { status: "rejected", code: "REQUESTER_UNAVAILABLE", retryAt: null };
  }

  const decision = await database.$transaction((transaction) =>
    evaluateViewerRefreshRequestFromDatabase({
      database: transaction,
      requesterProfileId: requester.id,
      targetProfileId,
      policy,
      now,
    }), {
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    maxWait: 10_000,
    timeout: 15_000,
  });

  if (decision.status === "allowed") {
    return { status: "ready", targetProfileId };
  }
  if (decision.status === "deduplicated") {
    return {
      status: "active",
      jobId: decision.jobId,
      targetProfileId,
      jobStatus: decision.jobStatus,
    };
  }
  return decision;
}

export async function readLzyumiViewerRefreshJobStatus({
  requesterUserId,
  targetProfileId,
  jobId,
  database = prisma,
}: {
  requesterUserId: string;
  targetProfileId: string;
  jobId: string;
  database?: typeof prisma;
}): Promise<LzyumiViewerRefreshJobStatusResult> {
  const [requester, job] = await Promise.all([
    database.accountProfile.findUnique({
      where: { userId: requesterUserId },
      select: requesterSelect,
    }),
    database.lzyumiViewerRefreshJob.findUnique({
      where: { id: jobId },
      select: {
        id: true,
        targetProfileId: true,
        status: true,
        terminalCode: true,
      },
    }),
  ]);

  if (!requester) return { status: "rejected", code: "REQUESTER_UNAVAILABLE" };
  if (!eligibleViewerRequester(requester)) {
    return { status: "rejected", code: "REQUESTER_INELIGIBLE" };
  }
  if (requester.id === targetProfileId) {
    return { status: "rejected", code: "OWNER_PATH_REQUIRED" };
  }
  if (!job || job.targetProfileId !== targetProfileId) {
    return { status: "rejected", code: "JOB_UNAVAILABLE" };
  }

  return {
    status: "found",
    jobId: job.id,
    targetProfileId: job.targetProfileId,
    jobStatus: job.status,
    terminalCode: job.terminalCode,
  };
}

export async function enqueueLzyumiViewerRefresh({
  requesterUserId,
  targetProfileId,
  policy,
  now = new Date(),
  database = prisma,
}: {
  requesterUserId: string;
  targetProfileId: string;
  policy: LzyumiViewerRefreshPolicy;
  now?: Date;
  database?: typeof prisma;
}): Promise<EnqueueLzyumiViewerRefreshResult> {
  const requester = await database.accountProfile.findUnique({
    where: { userId: requesterUserId },
    select: requesterSelect,
  });
  if (!requester) {
    return { status: "rejected", code: "REQUESTER_UNAVAILABLE", retryAt: null };
  }

  return database.$transaction(async (transaction) => {
    for (const key of orderedLzyumiViewerRefreshLockKeys(requester.id, targetProfileId)) {
      await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
    }

    const decision = await evaluateViewerRefreshRequestFromDatabase({
      database: transaction,
      requesterProfileId: requester.id,
      targetProfileId,
      policy,
      now,
    });

    if (decision.status === "rejected") return decision;
    if (decision.status === "deduplicated") {
      return {
        status: "deduplicated" as const,
        jobId: decision.jobId,
        targetProfileId,
        jobStatus: decision.jobStatus,
      };
    }

    const jobId = randomUUID();
    await transaction.$executeRaw(Prisma.sql`
      INSERT INTO public.lzyumi_viewer_refresh_jobs (
        id,
        requester_profile_id,
        target_profile_id,
        status,
        requested_at,
        updated_at
      ) VALUES (
        ${jobId}::uuid,
        ${requester.id},
        ${targetProfileId},
        'PENDING'::public."LzyumiViewerRefreshJobStatus",
        ${now},
        ${now}
      )
    `);
    return {
      status: "queued" as const,
      jobId,
      targetProfileId,
      jobStatus: "PENDING" as const,
    };
  }, {
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    maxWait: 10_000,
    timeout: 15_000,
  });
}
