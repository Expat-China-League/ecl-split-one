import { createHash, randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { resolveBooleanFeatureFlag } from "@/lib/feature-flags";
import { formatLzyumiRank, getLzyumiRankRows } from "@/lib/hub-profile";
import { LzyumiBrowserContractError } from "@/lib/lzyumi-browser-contract";
import { prisma } from "@/lib/prisma";
import {
  canReplaceWithSoloOnly,
  verifiedRankScope,
  resolveLzyumiSnapshotRefresh,
  shouldRefreshLzyumiSnapshots,
} from "@/lib/lzyumi-snapshot";
import {
  isSameLzyumiSnapshotWriteTarget,
  parseLzyumiSnapshotVersion,
  replaceLzyumiSnapshotIfCurrent,
  type LzyumiSnapshotWriteTarget,
} from "@/lib/lzyumi-snapshot-write";
import {
  eligibleViewerRequester,
  LzyumiViewerRefreshConfigurationError,
} from "@/lib/lzyumi-viewer-refresh-runtime";

type ViewerRefreshEnvironment = Readonly<Record<string, string | undefined>>;

export const MIN_LZYUMI_VIEWER_REFRESH_LEASE_MS = 30 * 1000;
export const MAX_LZYUMI_VIEWER_REFRESH_LEASE_MS = 10 * 60 * 1000;
export const MAX_LZYUMI_VIEWER_REFRESH_CONCURRENCY = 10;

export type LzyumiViewerRefreshWorkerPolicy = {
  leaseMs: number;
  maxConcurrentJobs: number;
};

export class LzyumiViewerRefreshLeaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LzyumiViewerRefreshLeaseError";
  }
}

export type LzyumiViewerRefreshClaim = {
  id: string;
  leaseToken: string;
  leaseExpiresAt: string;
  target: {
    profileId: string;
    riotName: string;
    riotTag: string;
    chinaServerId: number;
    openId: string;
    expectedLastLookupAt: string | null;
  };
};

export type LzyumiViewerRefreshExpectedTarget =
  LzyumiViewerRefreshClaim["target"];

export type LzyumiViewerRefreshSnapshotInput = {
  observedAt?: string;
  profileResponse: unknown;
  soloResponse: unknown;
  flexResponse: unknown;
  recentStat?: unknown;
};

export type LzyumiViewerRefreshFinalizeInput = {
  jobId: string;
  leaseToken: string;
  outcome:
    | {
        status: "SUCCEEDED";
        expectedTarget: LzyumiViewerRefreshExpectedTarget;
        snapshot: LzyumiViewerRefreshSnapshotInput;
      }
    | {
        status: "FAILED";
        terminalCode: "PROVIDER_UNAVAILABLE" | "IDENTITY_MISMATCH" | "INTERNAL_ERROR";
      };
};

export type LzyumiViewerRefreshFinalization = {
  status: "COMPLETED" | "FAILED" | "SKIPPED" | "CANCELLED";
  terminalCode: string;
  targetProfileId: string;
  replayed: boolean;
};

type PendingJobRow = {
  id: string;
  requester_profile_id: string;
  target_profile_id: string;
};

type FinalizeJobRow = PendingJobRow & {
  status: "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED" | "SKIPPED" | "CANCELLED";
  lease_token_hash: string | null;
  lease_expires_at: Date | null;
  terminal_code: string | null;
};

const targetSelect = {
  id: true,
  accountStatus: true,
  verificationStatus: true,
  riotName: true,
  riotTag: true,
  chinaServerId: true,
  openId: true,
  lzyumiRawProfile: true,
  lzyumiRecentStat: true,
  lzyumiRankedGames: true,
  lzyumiLastLookupAt: true,
} satisfies Prisma.AccountProfileSelect;

type ViewerRefreshTarget = Prisma.AccountProfileGetPayload<{
  select: typeof targetSelect;
}>;

function clean(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function validUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function eligibleTarget(target: ViewerRefreshTarget | null) {
  return Boolean(
    target &&
      target.accountStatus === "ACTIVE" &&
      target.verificationStatus === "VERIFIED" &&
      clean(target.riotName) &&
      clean(target.riotTag) &&
      Number.isSafeInteger(target.chinaServerId) &&
      Number(target.chinaServerId) > 0 &&
      clean(target.openId),
  );
}

function currentRank(raw: unknown) {
  const ranks = getLzyumiRankRows(raw);
  const rank = ranks.solo ?? ranks.flex;
  const formatted = formatLzyumiRank(rank);
  return formatted.label === "Unranked" ? null : formatted.label;
}

function snapshotWriteTarget(target: ViewerRefreshTarget): LzyumiSnapshotWriteTarget {
  return {
    id: target.id,
    riotName: target.riotName,
    riotTag: target.riotTag,
    chinaServerId: target.chinaServerId,
    openId: target.openId,
    lzyumiLastLookupAt: target.lzyumiLastLookupAt,
  };
}

export function readLzyumiViewerRefreshLeaseMs(
  environment: ViewerRefreshEnvironment = process.env,
) {
  const raw = environment.LZYUMI_VIEWER_REFRESH_LEASE_MS?.trim() ?? "";
  const leaseMs = Number(raw);
  if (
    !raw ||
    !Number.isSafeInteger(leaseMs) ||
    leaseMs < MIN_LZYUMI_VIEWER_REFRESH_LEASE_MS ||
    leaseMs > MAX_LZYUMI_VIEWER_REFRESH_LEASE_MS
  ) {
    throw new LzyumiViewerRefreshConfigurationError(
      `LZYUMI_VIEWER_REFRESH_LEASE_MS must be between ${MIN_LZYUMI_VIEWER_REFRESH_LEASE_MS} and ${MAX_LZYUMI_VIEWER_REFRESH_LEASE_MS}.`,
    );
  }
  return leaseMs;
}

export function readLzyumiViewerRefreshWorkerPolicy(
  environment: ViewerRefreshEnvironment = process.env,
): LzyumiViewerRefreshWorkerPolicy {
  const concurrencyRaw = environment.LZYUMI_VIEWER_REFRESH_MAX_CONCURRENT_JOBS?.trim() ?? "";
  const maxConcurrentJobs = Number(concurrencyRaw);
  if (
    !concurrencyRaw ||
    !Number.isSafeInteger(maxConcurrentJobs) ||
    maxConcurrentJobs <= 0 ||
    maxConcurrentJobs > MAX_LZYUMI_VIEWER_REFRESH_CONCURRENCY
  ) {
    throw new LzyumiViewerRefreshConfigurationError(
      `LZYUMI_VIEWER_REFRESH_MAX_CONCURRENT_JOBS must be between 1 and ${MAX_LZYUMI_VIEWER_REFRESH_CONCURRENCY}.`,
    );
  }
  return {
    leaseMs: readLzyumiViewerRefreshLeaseMs(environment),
    maxConcurrentJobs,
  };
}

export function isLzyumiViewerRefreshWorkerEnabled(
  environment?: ViewerRefreshEnvironment,
) {
  return resolveBooleanFeatureFlag("lzyumi.viewer-refresh", {
    ...(environment ? { environment } : {}),
    runtime: "web",
  });
}

async function lockRefreshProfiles(
  transaction: Prisma.TransactionClient,
  job: PendingJobRow,
) {
  const { target_profile_id: targetId, requester_profile_id: requesterId } = job;
  // Lock in stable order, including when two profiles request each other.
  // The original requester remains responsible for deduplicated viewer work.
  const rows = await transaction.$queryRaw<Array<{
    id: string;
    accountStatus: string;
    verificationStatus: string;
    kookId: string | null;
  }>>(Prisma.sql`
    SELECT id, "accountStatus"::text AS "accountStatus",
      "verificationStatus"::text AS "verificationStatus", "kookId"
    FROM public."AccountProfile"
    WHERE id IN (${targetId}, ${requesterId})
    ORDER BY id
    FOR UPDATE
  `);
  if (requesterId !== targetId && !eligibleViewerRequester(rows.find(row => row.id === requesterId))) {
    return { revoked: true, target: null };
  }
  const target = await transaction.accountProfile.findUnique({
    where: { id: targetId },
    select: targetSelect,
  });
  return { revoked: false, target };
}

async function terminalizeJob(
  transaction: Prisma.TransactionClient,
  jobId: string,
  status: "COMPLETED" | "FAILED" | "SKIPPED" | "CANCELLED",
  terminalCode: string,
  now: Date,
) {
  const updated = await transaction.$executeRaw(Prisma.sql`
    UPDATE public.lzyumi_viewer_refresh_jobs
    SET
      status = ${status}::public."LzyumiViewerRefreshJobStatus",
      terminal_code = ${terminalCode}::public."LzyumiViewerRefreshTerminalCode",
      completed_at = ${now},
      updated_at = ${now}
    WHERE id = ${jobId}::uuid
      AND status IN (
        'PENDING'::public."LzyumiViewerRefreshJobStatus",
        'PROCESSING'::public."LzyumiViewerRefreshJobStatus"
      )
  `);
  if (updated !== 1) {
    throw new Error("The viewer refresh job could not be terminalized exactly once.");
  }
}

export async function claimNextLzyumiViewerRefreshJob({
  now = new Date(),
  leaseMs,
  maxConcurrentJobs,
  allowOwnerJobs = false,
  allowViewerJobs = true,
  database = prisma,
}: {
  now?: Date;
  leaseMs: number;
  maxConcurrentJobs: number;
  allowOwnerJobs?: boolean;
  allowViewerJobs?: boolean;
  database?: typeof prisma;
}): Promise<LzyumiViewerRefreshClaim | null> {
  if (!allowOwnerJobs && !allowViewerJobs) return null;
  if (!Number.isFinite(now.getTime())) throw new Error("now must be a valid date.");
  if (
    !Number.isSafeInteger(leaseMs) ||
    leaseMs < MIN_LZYUMI_VIEWER_REFRESH_LEASE_MS ||
    leaseMs > MAX_LZYUMI_VIEWER_REFRESH_LEASE_MS
  ) {
    throw new Error("leaseMs is outside the supported range.");
  }
  if (
    !Number.isSafeInteger(maxConcurrentJobs) ||
    maxConcurrentJobs <= 0 ||
    maxConcurrentJobs > MAX_LZYUMI_VIEWER_REFRESH_CONCURRENCY
  ) {
    throw new Error("maxConcurrentJobs is outside the supported range.");
  }

  return database.$transaction(async (transaction) => {
    await transaction.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext('lzyumi-viewer-refresh:queue'))
    `;
    await transaction.$executeRaw(Prisma.sql`
      UPDATE public.lzyumi_viewer_refresh_jobs
      SET
        status = 'FAILED'::public."LzyumiViewerRefreshJobStatus",
        terminal_code = 'LEASE_EXPIRED'::public."LzyumiViewerRefreshTerminalCode",
        completed_at = ${now},
        updated_at = ${now}
      WHERE status = 'PROCESSING'::public."LzyumiViewerRefreshJobStatus"
        AND lease_expires_at <= ${now}
    `);
    const processingRows = await transaction.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
      SELECT COUNT(*)::bigint AS count
      FROM public.lzyumi_viewer_refresh_jobs
      WHERE status = 'PROCESSING'::public."LzyumiViewerRefreshJobStatus"
    `);
    if (Number(processingRows[0]?.count ?? BigInt(0)) >= maxConcurrentJobs) {
      return null;
    }

    for (;;) {
      const rows = await transaction.$queryRaw<PendingJobRow[]>(Prisma.sql`
        SELECT id, requester_profile_id, target_profile_id
        FROM public.lzyumi_viewer_refresh_jobs
        WHERE status = 'PENDING'::public."LzyumiViewerRefreshJobStatus"
          AND attempt_count = 0
          AND (
            (${allowOwnerJobs} AND requester_profile_id = target_profile_id)
            OR (${allowViewerJobs} AND requester_profile_id <> target_profile_id)
          )
        ORDER BY (requester_profile_id = target_profile_id) DESC, requested_at ASC, id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      `);
      const job = rows[0];
      if (!job) return null;

      const { target, revoked } = await lockRefreshProfiles(transaction, job);
      if (revoked) {
        await terminalizeJob(transaction, job.id, "CANCELLED", "TARGET_INELIGIBLE", now);
        continue;
      }
      if (!eligibleTarget(target)) {
        await terminalizeJob(
          transaction,
          job.id,
          "SKIPPED",
          "TARGET_INELIGIBLE",
          now,
        );
        continue;
      }
      if (!shouldRefreshLzyumiSnapshots(
        target!.lzyumiRawProfile,
        target!.lzyumiRankedGames,
        target!.lzyumiLastLookupAt,
        now.getTime(),
      )) {
        await terminalizeJob(
          transaction,
          job.id,
          "SKIPPED",
          "SNAPSHOT_SUPERSEDED",
          now,
        );
        continue;
      }

      const leaseToken = randomBytes(32).toString("hex");
      const leaseExpiresAt = new Date(now.getTime() + leaseMs);
      const claimed = await transaction.$executeRaw(Prisma.sql`
        UPDATE public.lzyumi_viewer_refresh_jobs
        SET
          status = 'PROCESSING'::public."LzyumiViewerRefreshJobStatus",
          attempt_count = 1,
          lease_token_hash = ${sha256(leaseToken)},
          lease_expires_at = ${leaseExpiresAt},
          attempted_at = ${now},
          updated_at = ${now}
        WHERE id = ${job.id}::uuid
          AND status = 'PENDING'::public."LzyumiViewerRefreshJobStatus"
          AND attempt_count = 0
      `);
      if (claimed !== 1) continue;

      return {
        id: job.id,
        leaseToken,
        leaseExpiresAt: leaseExpiresAt.toISOString(),
        target: {
          profileId: target!.id,
          riotName: target!.riotName,
          riotTag: target!.riotTag,
          chinaServerId: target!.chinaServerId!,
          openId: target!.openId!,
          expectedLastLookupAt: target!.lzyumiLastLookupAt?.toISOString() ?? null,
        },
      };
    }
  }, {
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    maxWait: 10_000,
    timeout: 15_000,
  });
}

function expectedWriteTarget(
  expected: LzyumiViewerRefreshExpectedTarget,
): LzyumiSnapshotWriteTarget | null {
  const parsed = parseLzyumiSnapshotVersion(expected.expectedLastLookupAt);
  if (
    !validUuid(clean(expected.profileId)) ||
    !clean(expected.riotName) ||
    !clean(expected.riotTag) ||
    !Number.isSafeInteger(expected.chinaServerId) ||
    expected.chinaServerId <= 0 ||
    !clean(expected.openId) ||
    !parsed.ok
  ) return null;

  return {
    id: expected.profileId,
    riotName: expected.riotName,
    riotTag: expected.riotTag,
    chinaServerId: expected.chinaServerId,
    openId: expected.openId,
    lzyumiLastLookupAt: parsed.value,
  };
}

function finalizationFromJob(
  job: FinalizeJobRow,
  replayed: boolean,
): LzyumiViewerRefreshFinalization {
  if (
    !["COMPLETED", "FAILED", "SKIPPED", "CANCELLED"].includes(job.status) ||
    !job.terminal_code
  ) {
    throw new Error("The viewer refresh job is not terminal.");
  }
  return {
    status: job.status as LzyumiViewerRefreshFinalization["status"],
    terminalCode: job.terminal_code,
    targetProfileId: job.target_profile_id,
    replayed,
  };
}

async function readFinalizeJob(
  transaction: Prisma.TransactionClient,
  jobId: string,
) {
  const rows = await transaction.$queryRaw<FinalizeJobRow[]>(Prisma.sql`
    SELECT
      id,
      requester_profile_id,
      target_profile_id,
      status,
      lease_token_hash,
      lease_expires_at,
      terminal_code
    FROM public.lzyumi_viewer_refresh_jobs
    WHERE id = ${jobId}::uuid
    FOR UPDATE
  `);
  return rows[0] ?? null;
}

export async function finalizeLzyumiViewerRefreshJob({
  input,
  now = new Date(),
  database = prisma,
}: {
  input: LzyumiViewerRefreshFinalizeInput;
  now?: Date;
  database?: typeof prisma;
}): Promise<LzyumiViewerRefreshFinalization> {
  const jobId = clean(input.jobId);
  const leaseToken = clean(input.leaseToken);
  if (!validUuid(jobId) || !/^[0-9a-f]{64}$/i.test(leaseToken)) {
    throw new LzyumiViewerRefreshLeaseError("The viewer refresh lease is invalid.");
  }
  if (!Number.isFinite(now.getTime())) throw new Error("now must be a valid date.");
  const leaseTokenHash = sha256(leaseToken);

  return database.$transaction(async (transaction) => {
    const job = await readFinalizeJob(transaction, jobId);
    if (!job) throw new LzyumiViewerRefreshLeaseError("The viewer refresh job was not found.");
    if (job.lease_token_hash !== leaseTokenHash) {
      throw new LzyumiViewerRefreshLeaseError("The viewer refresh lease is invalid.");
    }
    if (job.status !== "PROCESSING") return finalizationFromJob(job, true);

    if (!job.lease_expires_at || job.lease_expires_at.getTime() <= now.getTime()) {
      await terminalizeJob(transaction, job.id, "FAILED", "LEASE_EXPIRED", now);
      return {
        status: "FAILED",
        terminalCode: "LEASE_EXPIRED",
        targetProfileId: job.target_profile_id,
        replayed: false,
      };
    }

    if (input.outcome.status === "FAILED") {
      await terminalizeJob(
        transaction,
        job.id,
        "FAILED",
        input.outcome.terminalCode,
        now,
      );
      return {
        status: "FAILED",
        terminalCode: input.outcome.terminalCode,
        targetProfileId: job.target_profile_id,
        replayed: false,
      };
    }

    const expected = expectedWriteTarget(input.outcome.expectedTarget);
    const { target, revoked } = await lockRefreshProfiles(transaction, job);
    if (revoked) {
      await terminalizeJob(transaction, job.id, "CANCELLED", "TARGET_INELIGIBLE", now);
      return {
        status: "CANCELLED",
        terminalCode: "TARGET_INELIGIBLE",
        targetProfileId: job.target_profile_id,
        replayed: false,
      };
    }
    if (!eligibleTarget(target)) {
      await terminalizeJob(transaction, job.id, "SKIPPED", "TARGET_INELIGIBLE", now);
      return {
        status: "SKIPPED",
        terminalCode: "TARGET_INELIGIBLE",
        targetProfileId: job.target_profile_id,
        replayed: false,
      };
    }
    if (!expected || expected.id !== job.target_profile_id) {
      await terminalizeJob(transaction, job.id, "SKIPPED", "TARGET_CHANGED", now);
      return {
        status: "SKIPPED",
        terminalCode: "TARGET_CHANGED",
        targetProfileId: job.target_profile_id,
        replayed: false,
      };
    }

    const current = snapshotWriteTarget(target!);
    const sameIdentity = current.id === expected.id &&
      current.riotName === expected.riotName &&
      current.riotTag === expected.riotTag &&
      current.chinaServerId === expected.chinaServerId &&
      current.openId === expected.openId;
    if (!sameIdentity) {
      await terminalizeJob(transaction, job.id, "SKIPPED", "TARGET_CHANGED", now);
      return {
        status: "SKIPPED",
        terminalCode: "TARGET_CHANGED",
        targetProfileId: job.target_profile_id,
        replayed: false,
      };
    }
    if (!isSameLzyumiSnapshotWriteTarget(current, expected)) {
      await terminalizeJob(transaction, job.id, "SKIPPED", "SNAPSHOT_SUPERSEDED", now);
      return {
        status: "SKIPPED",
        terminalCode: "SNAPSHOT_SUPERSEDED",
        targetProfileId: job.target_profile_id,
        replayed: false,
      };
    }
    if (!shouldRefreshLzyumiSnapshots(
      target!.lzyumiRawProfile,
      target!.lzyumiRankedGames,
      target!.lzyumiLastLookupAt,
      now.getTime(),
    )) {
      await terminalizeJob(transaction, job.id, "SKIPPED", "SNAPSHOT_SUPERSEDED", now);
      return {
        status: "SKIPPED",
        terminalCode: "SNAPSHOT_SUPERSEDED",
        targetProfileId: job.target_profile_id,
        replayed: false,
      };
    }

    const snapshot = input.outcome.snapshot;
    const observed = snapshot.observedAt === undefined ? now : new Date(snapshot.observedAt);
    if (!Number.isFinite(observed.getTime()) || observed > now
      || now.getTime() - observed.getTime() >= 5 * 60 * 1000
      || (current.lzyumiLastLookupAt && observed <= current.lzyumiLastLookupAt)) {
      await terminalizeJob(transaction, job.id, "SKIPPED", "SNAPSHOT_SUPERSEDED", now);
      return {
        status: "SKIPPED",
        terminalCode: "SNAPSHOT_SUPERSEDED",
        targetProfileId: job.target_profile_id,
        replayed: false,
      };
    }
    const refresh = resolveLzyumiSnapshotRefresh(
      {
        rawProfile: target!.lzyumiRawProfile,
        recentStat: target!.lzyumiRecentStat,
        rankedGames: target!.lzyumiRankedGames,
        lastLookupAt: target!.lzyumiLastLookupAt,
      },
      {
        profileResponse: snapshot.profileResponse,
        soloResponse: snapshot.soloResponse,
        flexResponse: snapshot.flexResponse,
        recentStat: snapshot.recentStat ?? {
          status: "unavailable",
          reason: "network-rejected",
        },
        riotName: target!.riotName,
        riotTag: target!.riotTag,
        areaId: target!.chinaServerId!,
        existingOpenId: target!.openId,
        fetchedAt: observed,
      },
    );
    if (refresh.status === "rejected") {
      const error = refresh.error;
      const failure = error instanceof LzyumiBrowserContractError
        ? { endpoint: error.endpoint, kind: error.kind }
        : { kind: error.code };
      console.warn(JSON.stringify({
        schemaVersion: 1,
        event: "ecl.lzyumi.viewer-refresh-failure",
        stage: "snapshot-validation",
        ...failure,
      }));
      const identityFailure = [
        "IDENTITY_MISMATCH",
        "OPEN_ID_MISMATCH",
        "SERVER_MISMATCH",
      ].includes("code" in refresh.error ? refresh.error.code : "");
      const terminalCode = identityFailure
        ? "IDENTITY_MISMATCH"
        : "PROVIDER_UNAVAILABLE";
      await terminalizeJob(transaction, job.id, "FAILED", terminalCode, now);
      return {
        status: "FAILED",
        terminalCode,
        targetProfileId: job.target_profile_id,
        replayed: false,
      };
    }

    const scope = snapshot.observedAt === undefined
      ? "legacy"
      : verifiedRankScope(snapshot.profileResponse, snapshot.flexResponse);
    if (scope === "invalid" || (scope === "solo" && !canReplaceWithSoloOnly(target!))) {
      await terminalizeJob(transaction, job.id, "FAILED", "PROVIDER_UNAVAILABLE", now);
      return {
        status: "FAILED",
        terminalCode: "PROVIDER_UNAVAILABLE",
        targetProfileId: job.target_profile_id,
        replayed: false,
      };
    }

    const ranks = getLzyumiRankRows(refresh.rawProfile);
    const replaced = await replaceLzyumiSnapshotIfCurrent({
      database: transaction,
      target: current,
      data: {
        openId: refresh.identity.openId,
        lzyumiVerifiedAt: observed,
        lzyumiLastLookupAt: observed,
        lzyumiRawProfile: refresh.rawProfile as Prisma.InputJsonValue,
        lzyumiRecentStat: refresh.recentStat
          ? (refresh.recentStat as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        lzyumiRankedGames: refresh.rankedGames as Prisma.InputJsonValue,
        currentRank: ranks.solo || ranks.flex ? currentRank(refresh.rawProfile) : null,
      },
    });
    if (!replaced) {
      await terminalizeJob(transaction, job.id, "SKIPPED", "SNAPSHOT_SUPERSEDED", now);
      return {
        status: "SKIPPED",
        terminalCode: "SNAPSHOT_SUPERSEDED",
        targetProfileId: job.target_profile_id,
        replayed: false,
      };
    }

    await terminalizeJob(transaction, job.id, "COMPLETED", "SNAPSHOT_REPLACED", now);
    return {
      status: "COMPLETED",
      terminalCode: "SNAPSHOT_REPLACED",
      targetProfileId: job.target_profile_id,
      replayed: false,
    };
  }, {
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    maxWait: 10_000,
    timeout: 15_000,
  });
}
