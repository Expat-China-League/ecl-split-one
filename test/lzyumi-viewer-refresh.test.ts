import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  enqueueLzyumiOwnerRefresh,
  inspectLzyumiOwnerRefresh,
  readLzyumiOwnerRefreshJobStatus,
  readLzyumiOwnerRefreshPolicy,
} from "../lib/lzyumi-owner-refresh-runtime";

import {
  evaluateLzyumiViewerRefreshRequest,
  type LzyumiViewerRefreshPolicy,
  type LzyumiViewerRefreshRequestInput,
} from "../lib/lzyumi-viewer-refresh";
import {
  enqueueLzyumiViewerRefresh,
  inspectLzyumiViewerRefresh,
  LzyumiViewerRefreshConfigurationError,
  orderedLzyumiViewerRefreshLockKeys,
  readLzyumiViewerRefreshJobStatus,
  readLzyumiViewerRefreshPolicy,
} from "../lib/lzyumi-viewer-refresh-runtime";
import {
  claimNextLzyumiViewerRefreshJob,
  finalizeLzyumiViewerRefreshJob,
  readLzyumiViewerRefreshLeaseMs,
  readLzyumiViewerRefreshWorkerPolicy,
} from "../lib/lzyumi-viewer-refresh-worker-runtime";

const minute = 60_000;
const day = 24 * 60 * minute;
const now = new Date("2026-12-03T00:00:00.000Z");
const viewerOneId = "00000000-0000-4000-8000-000000000001";
const targetId = "00000000-0000-4000-8000-000000000002";
const viewerTwoId = "00000000-0000-4000-8000-000000000003";

const policy: LzyumiViewerRefreshPolicy = {
  targetCooldownMs: 30 * minute,
  targetWindowMs: day,
  targetMaxAttemptsPerWindow: 4,
  requesterCooldownMs: 2 * minute,
  requesterWindowMs: day,
  requesterMaxAttemptsPerWindow: 10,
  maxPendingJobs: 100,
};

function requestInput(
  overrides: Partial<LzyumiViewerRefreshRequestInput> = {},
): LzyumiViewerRefreshRequestInput {
  return {
    now,
    requester: {
      profileId: viewerOneId,
      active: true,
      verified: true,
      hasKookId: true,
    },
    target: {
      profileId: targetId,
      active: true,
      verified: true,
      riotName: "SyntheticTarget",
      riotTag: "T100",
      chinaServerId: 1,
      openId: "synthetic-open-id",
      snapshotIsStale: true,
    },
    activeJob: null,
    targetWindow: { count: 0, oldestAt: null, latestAt: null },
    requesterWindow: { count: 0, oldestAt: null, latestAt: null },
    pendingJobCount: 0,
    ...overrides,
  };
}

test("allows an active KOOK-verified ECL viewer but keeps owner refresh separate", () => {
  assert.deepEqual(evaluateLzyumiViewerRefreshRequest(requestInput(), policy), {
    status: "allowed",
  });
  assert.deepEqual(evaluateLzyumiViewerRefreshRequest(requestInput({
    requester: { ...requestInput().requester, profileId: targetId },
  }), policy), {
    status: "rejected",
    code: "OWNER_PATH_REQUIRED",
    retryAt: null,
  });
});

test("rejects requesters without active verified KOOK linkage", () => {
  for (const requester of [
    { ...requestInput().requester, profileId: null },
    { ...requestInput().requester, active: false },
    { ...requestInput().requester, verified: false },
    { ...requestInput().requester, hasKookId: false },
  ]) {
    const decision = evaluateLzyumiViewerRefreshRequest(requestInput({ requester }), policy);
    assert.equal(decision.status, "rejected");
    if (decision.status === "rejected") {
      assert.match(decision.code, /^REQUESTER_(?:UNAVAILABLE|INELIGIBLE)$/);
    }
  }
});

test("rejects unavailable, incomplete-identity, and fresh targets", () => {
  const cases: Array<[Partial<LzyumiViewerRefreshRequestInput["target"]>, string]> = [
    [{ active: false }, "TARGET_UNAVAILABLE"],
    [{ verified: false }, "TARGET_UNAVAILABLE"],
    [{ riotTag: "" }, "IDENTITY_INCOMPLETE"],
    [{ chinaServerId: null }, "IDENTITY_INCOMPLETE"],
    [{ openId: null }, "IDENTITY_INCOMPLETE"],
    [{ snapshotIsStale: false }, "SNAPSHOT_FRESH"],
  ];
  for (const [target, code] of cases) {
    const decision = evaluateLzyumiViewerRefreshRequest(requestInput({
      target: { ...requestInput().target, ...target },
    }), policy);
    assert.equal(decision.status, "rejected");
    if (decision.status === "rejected") assert.equal(decision.code, code);
  }
});

test("deduplicates active target work before spending another cooldown or budget", () => {
  const activeJob = {
    id: "00000000-0000-4000-8000-000000000010",
    status: "PROCESSING" as const,
  };
  const latest = new Date(now.getTime() - minute);
  assert.deepEqual(evaluateLzyumiViewerRefreshRequest(requestInput({
    activeJob,
    targetWindow: { count: 4, oldestAt: latest, latestAt: latest },
    requesterWindow: { count: 10, oldestAt: latest, latestAt: latest },
    pendingJobCount: policy.maxPendingJobs,
  }), policy), {
    status: "deduplicated",
    jobId: activeJob.id,
    jobStatus: activeJob.status,
  });
});

test("enforces target and requester cooldowns, rolling budgets, and queue capacity", () => {
  const targetLatest = new Date(now.getTime() - 29 * minute);
  assert.deepEqual(evaluateLzyumiViewerRefreshRequest(requestInput({
    targetWindow: { count: 1, oldestAt: targetLatest, latestAt: targetLatest },
  }), policy), {
    status: "rejected",
    code: "TARGET_COOLDOWN",
    retryAt: new Date(now.getTime() + minute),
  });

  const targetOldest = new Date(now.getTime() - 23 * 60 * minute);
  assert.deepEqual(evaluateLzyumiViewerRefreshRequest(requestInput({
    targetWindow: {
      count: policy.targetMaxAttemptsPerWindow,
      oldestAt: targetOldest,
      latestAt: new Date(now.getTime() - policy.targetCooldownMs),
    },
  }), policy), {
    status: "rejected",
    code: "TARGET_BUDGET_EXHAUSTED",
    retryAt: new Date(now.getTime() + 60 * minute),
  });

  const requesterLatest = new Date(now.getTime() - minute);
  assert.deepEqual(evaluateLzyumiViewerRefreshRequest(requestInput({
    requesterWindow: { count: 1, oldestAt: requesterLatest, latestAt: requesterLatest },
  }), policy), {
    status: "rejected",
    code: "REQUESTER_COOLDOWN",
    retryAt: new Date(now.getTime() + minute),
  });

  const requesterOldest = new Date(now.getTime() - 23 * 60 * minute);
  assert.deepEqual(evaluateLzyumiViewerRefreshRequest(requestInput({
    requesterWindow: {
      count: policy.requesterMaxAttemptsPerWindow,
      oldestAt: requesterOldest,
      latestAt: new Date(now.getTime() - policy.requesterCooldownMs),
    },
  }), policy), {
    status: "rejected",
    code: "REQUESTER_BUDGET_EXHAUSTED",
    retryAt: new Date(now.getTime() + 60 * minute),
  });

  assert.deepEqual(evaluateLzyumiViewerRefreshRequest(requestInput({
    pendingJobCount: policy.maxPendingJobs,
  }), policy), {
    status: "rejected",
    code: "QUEUE_FULL",
    retryAt: null,
  });
});

test("configuration and inconsistent persistence facts fail closed", () => {
  assert.throws(
    () => readLzyumiViewerRefreshPolicy({}),
    LzyumiViewerRefreshConfigurationError,
  );
  const environment = {
    LZYUMI_VIEWER_REFRESH_ENABLED: "true",
    LZYUMI_VIEWER_REFRESH_TARGET_COOLDOWN_MS: String(policy.targetCooldownMs),
    LZYUMI_VIEWER_REFRESH_TARGET_WINDOW_MS: String(policy.targetWindowMs),
    LZYUMI_VIEWER_REFRESH_TARGET_MAX_ATTEMPTS: String(policy.targetMaxAttemptsPerWindow),
    LZYUMI_VIEWER_REFRESH_REQUESTER_COOLDOWN_MS: String(policy.requesterCooldownMs),
    LZYUMI_VIEWER_REFRESH_REQUESTER_WINDOW_MS: String(policy.requesterWindowMs),
    LZYUMI_VIEWER_REFRESH_REQUESTER_MAX_ATTEMPTS: String(
      policy.requesterMaxAttemptsPerWindow,
    ),
    LZYUMI_VIEWER_REFRESH_MAX_PENDING_JOBS: String(policy.maxPendingJobs),
  };
  assert.deepEqual(readLzyumiViewerRefreshPolicy(environment), policy);
  assert.throws(
    () => readLzyumiViewerRefreshPolicy({
      ...environment,
      LZYUMI_VIEWER_REFRESH_TARGET_COOLDOWN_MS: String(day + 1),
    }),
    LzyumiViewerRefreshConfigurationError,
  );
  assert.throws(() => evaluateLzyumiViewerRefreshRequest(requestInput({
    targetWindow: { count: 1, oldestAt: null, latestAt: null },
  }), policy), /targetWindow/);
  assert.throws(
    () => readLzyumiViewerRefreshLeaseMs({}),
    LzyumiViewerRefreshConfigurationError,
  );
  assert.deepEqual(readLzyumiViewerRefreshWorkerPolicy({
    LZYUMI_VIEWER_REFRESH_LEASE_MS: String(5 * minute),
    LZYUMI_VIEWER_REFRESH_MAX_CONCURRENT_JOBS: "1",
  }), { leaseMs: 5 * minute, maxConcurrentJobs: 1 });
  assert.throws(
    () => readLzyumiViewerRefreshLeaseMs({
      LZYUMI_VIEWER_REFRESH_LEASE_MS: String(10 * minute + 1),
    }),
    LzyumiViewerRefreshConfigurationError,
  );
});

test("viewer refresh locks queue, requester, and target in deterministic order", () => {
  assert.deepEqual(orderedLzyumiViewerRefreshLockKeys(viewerOneId, targetId), [
    "lzyumi-viewer-refresh:queue",
    `lzyumi-viewer-refresh:requester:${viewerOneId}`,
    `lzyumi-viewer-refresh:target:${targetId}`,
  ]);
});

type FakeJob = {
  id: string;
  requesterProfileId: string;
  targetProfileId: string;
  status: "PENDING" | "PROCESSING" | "COMPLETED" | "CANCELLED";
  terminalCode?: string;
  requestedAt: Date;
  attemptedAt: Date | null;
};

type SqlLike = { strings?: readonly string[]; values?: unknown[] } | readonly string[];

function sqlText(query: SqlLike) {
  if (Array.isArray(query)) return (query as readonly string[]).join("?");
  return (query as { strings?: readonly string[] }).strings?.join("?") ?? "";
}

class ViewerRefreshFakeDatabase {
  jobs: FakeJob[] = [];
  legacyOwnerPermits: Date[] = [];
  private transactionTail: Promise<void> = Promise.resolve();

  private profiles = new Map([
    [viewerOneId, {
      id: viewerOneId,
      userId: "viewer-one-user",
      accountStatus: "ACTIVE",
      verificationStatus: "VERIFIED",
      kookId: "kook-viewer-one",
    }],
    [viewerTwoId, {
      id: viewerTwoId,
      userId: "viewer-two-user",
      accountStatus: "ACTIVE",
      verificationStatus: "VERIFIED",
      kookId: "kook-viewer-two",
    }],
    [targetId, {
      id: targetId,
      userId: "target-user",
      accountStatus: "ACTIVE",
      verificationStatus: "VERIFIED",
      kookId: null,
      riotName: "SyntheticTarget",
      riotTag: "T100",
      chinaServerId: 1,
      openId: "synthetic-open-id",
      lzyumiRawProfile: null,
      lzyumiRankedGames: null,
      lzyumiLastLookupAt: null,
    }],
  ]);

  accountProfile = {
    findUnique: async ({ where }: { where: { userId?: string; id?: string } }) => {
      return [...this.profiles.values()].find((profile) =>
        where.userId ? profile.userId === where.userId : profile.id === where.id
      ) ?? null;
    },
  };

  $transaction = async <T>(operation: (transaction: unknown) => Promise<T>) => {
    const previous = this.transactionTail;
    let release!: () => void;
    this.transactionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation(this.transaction());
    } finally {
      release();
    }
  };

  lzyumiViewerRefreshJob = {
    findUnique: async ({ where }: { where: { id: string; targetProfileId: string } }) => {
      const job = this.jobs.find((row) => row.id === where.id && row.targetProfileId === where.targetProfileId);
      return job ? { ...job, terminalCode: null } : null;
    },
  };

  private transaction() {
    return {
      accountProfile: { findUnique: this.accountProfile.findUnique },
      $queryRaw: async (query: { strings?: readonly string[]; values?: unknown[] }) => {
        const text = sqlText(query);
        const values = query.values ?? [];
        const ownerJob = (job: FakeJob) => job.requesterProfileId === job.targetProfileId;
        if (text.includes("ORDER BY requested_at ASC") || text.includes("AS owner_requested")) {
          return this.jobs
            .filter((job) =>
              job.targetProfileId === values[0] &&
              (job.status === "PENDING" || job.status === "PROCESSING")
            )
            .map((job) => ({ id: job.id, status: job.status, owner_requested: ownerJob(job) }));
        }
        if (text.includes("AS owner_attempts")) {
          const targetJobs = this.jobs.filter((job) => ownerJob(job) && job.targetProfileId === values[0]);
          const times = [...this.legacyOwnerPermits, ...targetJobs.map((job) => this.effectiveAt(job))];
          if (text.includes("SELECT MAX(issued_at) AS latest")) {
            return [{ latest: times.length ? new Date(Math.max(...times.map((date) => date.getTime()))) : null }];
          }
          return [this.windowDates(times.filter((date) => date >= (values[1] as Date)))];
        }
        if (text.includes("COUNT(*)::bigint") && text.includes("WHERE target_profile_id")) {
          return [this.windowRow(this.jobs.filter((job) =>
            !ownerJob(job) && job.targetProfileId === values[0] && this.effectiveAt(job) >= (values[1] as Date)
          ))];
        }
        if (text.includes("COUNT(*)::bigint") && text.includes("WHERE requester_profile_id")) {
          return [this.windowRow(this.jobs.filter((job) =>
            !ownerJob(job) && job.requesterProfileId === values[0] && this.effectiveAt(job) >= (values[1] as Date)
          ))];
        }
        if (text.includes("COUNT(*)::bigint") && text.includes("status IN")) {
          const countingOwners = text.includes("requester_profile_id = target_profile_id");
          const count = this.jobs.filter((job) => (
            (job.status === "PENDING" || job.status === "PROCESSING") && ownerJob(job) === countingOwners
          )).length;
          return [{ count: BigInt(count) }];
        }
        throw new Error(`Unhandled fake query: ${text}`);
      },
      $executeRaw: async (query: SqlLike, ...tagValues: unknown[]) => {
        const text = sqlText(query);
        const values = Array.isArray(query)
          ? tagValues
          : (query as { values?: unknown[] }).values ?? [];
        if (text.includes("pg_advisory_xact_lock")) return 1;
        if (text.includes("SNAPSHOT_SUPERSEDED") && text.includes("CANCELLED")) {
          const job = this.jobs.find((candidate) =>
            candidate.id === values[2] && candidate.targetProfileId === values[3] &&
            candidate.status === "PENDING" && candidate.requesterProfileId !== candidate.targetProfileId
          );
          if (!job) return 0;
          job.status = "CANCELLED";
          job.terminalCode = "SNAPSHOT_SUPERSEDED";
          return 1;
        }
        if (text.includes("INSERT INTO public.lzyumi_viewer_refresh_jobs")) {
          this.jobs.push({
            id: String(values[0]),
            requesterProfileId: String(values[1]),
            targetProfileId: String(values[2]),
            status: "PENDING",
            requestedAt: values[3] as Date,
            attemptedAt: null,
          });
          return 1;
        }
        throw new Error(`Unhandled fake execute: ${text}`);
      },
    };
  }

  private effectiveAt(job: FakeJob) {
    return job.attemptedAt ?? job.requestedAt;
  }

  private windowRow(jobs: FakeJob[]) {
    return this.windowDates(jobs.map((job) => this.effectiveAt(job)));
  }

  private windowDates(dates: Date[]) {
    const times = dates.map((date) => date.getTime());
    return {
      count: BigInt(dates.length),
      oldest: times.length ? new Date(Math.min(...times)) : null,
      latest: times.length ? new Date(Math.max(...times)) : null,
    };
  }
}

test("simultaneous viewers converge on one active target job", async () => {
  const database = new ViewerRefreshFakeDatabase();
  const [first, second] = await Promise.all([
    enqueueLzyumiViewerRefresh({
      requesterUserId: "viewer-one-user",
      targetProfileId: targetId,
      policy,
      now,
      database: database as never,
    }),
    enqueueLzyumiViewerRefresh({
      requesterUserId: "viewer-two-user",
      targetProfileId: targetId,
      policy,
      now,
      database: database as never,
    }),
  ]);

  assert.equal(database.jobs.length, 1);
  assert.deepEqual([first.status, second.status].sort(), ["deduplicated", "queued"]);
  assert.notEqual(first.status, "rejected");
  assert.notEqual(second.status, "rejected");
  if (first.status === "rejected" || second.status === "rejected") return;
  assert.equal(first.jobId, second.jobId);
});

test("viewer eligibility inspection is read-only and rejoins active target work", async () => {
  const database = new ViewerRefreshFakeDatabase();
  const ready = await inspectLzyumiViewerRefresh({
    requesterUserId: "viewer-one-user",
    targetProfileId: targetId,
    policy,
    now,
    database: database as never,
  });
  assert.deepEqual(ready, { status: "ready", targetProfileId: targetId });
  assert.equal(database.jobs.length, 0);

  const queued = await enqueueLzyumiViewerRefresh({
    requesterUserId: "viewer-one-user",
    targetProfileId: targetId,
    policy,
    now,
    database: database as never,
  });
  assert.notEqual(queued.status, "rejected");
  if (queued.status === "rejected") return;

  const active = await inspectLzyumiViewerRefresh({
    requesterUserId: "viewer-two-user",
    targetProfileId: targetId,
    policy,
    now,
    database: database as never,
  });
  assert.deepEqual(active, {
    status: "active",
    jobId: queued.jobId,
    targetProfileId: targetId,
    jobStatus: "PENDING",
  });
  assert.equal(database.jobs.length, 1);
});

test("viewer job status requires an eligible requester and exact target binding", async () => {
  const jobId = "00000000-0000-4000-8000-000000000010";
  const profiles = [
    {
      id: viewerOneId,
      userId: "viewer-one-user",
      accountStatus: "ACTIVE",
      verificationStatus: "VERIFIED",
      kookId: "kook-viewer-one",
    },
    {
      id: targetId,
      userId: "target-user",
      accountStatus: "ACTIVE",
      verificationStatus: "VERIFIED",
      kookId: "kook-target",
    },
    {
      id: viewerTwoId,
      userId: "viewer-two-user",
      accountStatus: "ACTIVE",
      verificationStatus: "VERIFIED",
      kookId: "kook-viewer-two",
    },
  ];
  const database = {
    accountProfile: {
      findUnique: async ({ where }: { where: { userId?: string; id?: string } }) =>
        profiles.find((profile) =>
          where.userId ? profile.userId === where.userId : profile.id === where.id
        ) ?? null,
    },
    lzyumiViewerRefreshJob: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === jobId
          ? {
              id: jobId,
              targetProfileId: targetId,
              status: "COMPLETED",
              terminalCode: "SNAPSHOT_REPLACED",
            }
          : null,
    },
  };

  const found = await readLzyumiViewerRefreshJobStatus({
    requesterUserId: "viewer-one-user",
    targetProfileId: targetId,
    jobId,
    database: database as never,
  });
  assert.deepEqual(found, {
    status: "found",
    jobId,
    targetProfileId: targetId,
    jobStatus: "COMPLETED",
    terminalCode: "SNAPSHOT_REPLACED",
  });

  const foreignTarget = await readLzyumiViewerRefreshJobStatus({
    requesterUserId: "viewer-one-user",
    targetProfileId: viewerTwoId,
    jobId,
    database: database as never,
  });
  assert.deepEqual(foreignTarget, { status: "rejected", code: "JOB_UNAVAILABLE" });
});

type WorkerJob = {
  ownerRequested?: boolean;
  id: string;
  targetProfileId: string;
  status: "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED" | "SKIPPED" | "CANCELLED";
  attemptCount: number;
  requestedAt: Date;
  attemptedAt: Date | null;
  leaseTokenHash: string | null;
  leaseExpiresAt: Date | null;
  terminalCode: string | null;
  completedAt: Date | null;
};

class ViewerWorkerFakeDatabase {
  viewer = {
    id: viewerOneId, accountStatus: "ACTIVE", verificationStatus: "VERIFIED",
    kookId: "fixture-link" as string | null,
  };
  viewerMissing = false;
  readonly profile = {
    id: targetId,
    accountStatus: "ACTIVE",
    verificationStatus: "VERIFIED",
    riotName: "SyntheticTarget",
    riotTag: "T100",
    chinaServerId: 1 as number | null,
    openId: "synthetic-open-id" as string | null,
    lzyumiRawProfile: null as unknown,
    lzyumiRecentStat: null as unknown,
    lzyumiRankedGames: null as unknown,
    lzyumiLastLookupAt: null as Date | null,
    lzyumiVerifiedAt: null as Date | null,
    currentRank: null as string | null,
  };
  readonly jobs: WorkerJob[] = [{
    id: "00000000-0000-4000-8000-000000000010",
    targetProfileId: targetId,
    status: "PENDING",
    attemptCount: 0,
    requestedAt: now,
    attemptedAt: null,
    leaseTokenHash: null,
    leaseExpiresAt: null,
    terminalCode: null,
    completedAt: null,
  }];

  accountProfile = {
    findUnique: async ({ where }: { where: { id: string } }) =>
      where.id === this.profile.id ? this.profile : null,
    updateMany: async ({ where, data }: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => {
      const sameDate = (left: unknown, right: Date | null) =>
        (left instanceof Date ? left.getTime() : left) === right?.getTime() ||
        (left === null && right === null);
      const matches = where.id === this.profile.id &&
        where.riotName === this.profile.riotName &&
        where.riotTag === this.profile.riotTag &&
        where.chinaServerId === this.profile.chinaServerId &&
        where.openId === this.profile.openId &&
        sameDate(where.lzyumiLastLookupAt, this.profile.lzyumiLastLookupAt);
      if (!matches) return { count: 0 };
      Object.assign(this.profile, data);
      return { count: 1 };
    },
  };

  $transaction = async <T>(operation: (transaction: unknown) => Promise<T>) =>
    operation(this.transaction());

  private transaction() {
    return {
      accountProfile: this.accountProfile,
      $queryRaw: async (query: { strings?: readonly string[]; values?: unknown[] }) => {
        const text = sqlText(query);
        const values = query.values ?? [];
        if (text.includes("FROM public.\"AccountProfile\"")) {
          assert.match(text, /ORDER BY id\s+FOR UPDATE/);
          return [this.profile, ...(this.viewerMissing ? [] : [this.viewer])]
            .filter(profile => values.includes(profile.id));
        }
        if (text.includes("lease_token_hash")) {
          const job = this.jobs.find((candidate) => candidate.id === values[0]);
          return job ? [{
            id: job.id,
            requester_profile_id: job.ownerRequested ? job.targetProfileId : this.viewer.id,
            target_profile_id: job.targetProfileId,
            status: job.status,
            lease_token_hash: job.leaseTokenHash,
            lease_expires_at: job.leaseExpiresAt,
            terminal_code: job.terminalCode,
          }] : [];
        }
        if (text.includes("COUNT(*)::bigint") && text.includes("PROCESSING")) {
          return [{
            count: BigInt(this.jobs.filter((candidate) => candidate.status === "PROCESSING").length),
          }];
        }
        if (text.includes("attempt_count = 0") && text.includes("SKIP LOCKED")) {
          assert.ok(text.includes("ORDER BY (requester_profile_id = target_profile_id) DESC"));
          const [allowOwnerJobs, allowViewerJobs] = values;
          const job = this.jobs
            .filter((candidate) => candidate.status === "PENDING" && candidate.attemptCount === 0 &&
              (candidate.ownerRequested ? allowOwnerJobs : allowViewerJobs))
            .sort((left, right) => Number(Boolean(right.ownerRequested)) - Number(Boolean(left.ownerRequested)) ||
              left.requestedAt.getTime() - right.requestedAt.getTime())[0];
          assert.match(text, /SELECT id, requester_profile_id, target_profile_id/);
          return job ? [{
            id: job.id,
            requester_profile_id: job.ownerRequested ? job.targetProfileId : this.viewer.id,
            target_profile_id: job.targetProfileId,
          }] : [];
        }
        throw new Error(`Unhandled worker fake query: ${text}`);
      },
      $executeRaw: async (query: SqlLike, ...tagValues: unknown[]) => {
        const text = sqlText(query);
        const values = Array.isArray(query)
          ? tagValues
          : (query as { values?: unknown[] }).values ?? [];
        if (text.includes("pg_advisory_xact_lock")) return 1;
        if (text.includes("lease_expires_at <=") && text.includes("LEASE_EXPIRED")) {
          const cutoff = values[2] as Date;
          let count = 0;
          for (const job of this.jobs) {
            if (
              job.status === "PROCESSING" &&
              job.leaseExpiresAt &&
              job.leaseExpiresAt <= cutoff
            ) {
              job.status = "FAILED";
              job.terminalCode = "LEASE_EXPIRED";
              job.completedAt = values[0] as Date;
              count += 1;
            }
          }
          return count;
        }
        if (text.includes("attempt_count = 1") && text.includes("lease_token_hash")) {
          const job = this.jobs.find((candidate) => candidate.id === values[4]);
          if (!job || job.status !== "PENDING" || job.attemptCount !== 0) return 0;
          job.status = "PROCESSING";
          job.attemptCount = 1;
          job.leaseTokenHash = String(values[0]);
          job.leaseExpiresAt = values[1] as Date;
          job.attemptedAt = values[2] as Date;
          return 1;
        }
        if (text.includes("terminal_code =") && text.includes("completed_at")) {
          const job = this.jobs.find((candidate) => candidate.id === values[4]);
          if (!job || (job.status !== "PENDING" && job.status !== "PROCESSING")) return 0;
          job.status = String(values[0]) as WorkerJob["status"];
          job.terminalCode = String(values[1]);
          job.completedAt = values[2] as Date;
          return 1;
        }
        throw new Error(`Unhandled worker fake execute: ${text}`);
      },
    };
  }
}

function viewerWorkerSnapshot() {
  return {
    profileResponse: {
      code: 1,
      battleInfo: {
        nameInfoNew: "SyntheticTarget#T100",
        openId: "synthetic-open-id",
        areaId: 1,
        mapOneInfoList: [{
          type: "RANKED_SOLO_5x5",
          tier: "EMERALD II",
          winPoint: 76,
          wins: 10,
          losses: 5,
        }],
      },
      data: [{ gameId: "profile-game", championId: 1, isWin: 1 }],
    },
    soloResponse: { code: 1, data: [{ gameId: "solo-game", championId: 1, isWin: 1 }] },
    flexResponse: { code: 1, data: [{ gameId: "flex-game", championId: 2, isWin: 0 }] },
    recentStat: { status: "unavailable", reason: "network-rejected" },
  };
}

test("worker claim is single-attempt and success atomically replaces the snapshot", async () => {
  const database = new ViewerWorkerFakeDatabase();
  const claim = await claimNextLzyumiViewerRefreshJob({
    now,
    leaseMs: 5 * minute,
    maxConcurrentJobs: 1,
    database: database as never,
  });
  assert.ok(claim);
  assert.equal(database.jobs[0].status, "PROCESSING");
  assert.equal(database.jobs[0].attemptCount, 1);
  database.jobs.push({
    ...database.jobs[0],
    id: "00000000-0000-4000-8000-000000000011",
    status: "PENDING",
    attemptCount: 0,
    attemptedAt: null,
    leaseTokenHash: null,
    leaseExpiresAt: null,
    terminalCode: null,
    completedAt: null,
  });
  assert.equal(await claimNextLzyumiViewerRefreshJob({
    now,
    leaseMs: 5 * minute,
    maxConcurrentJobs: 1,
    database: database as never,
  }), null);
  assert.equal(database.jobs[1].status, "PENDING");

  const result = await finalizeLzyumiViewerRefreshJob({
    now: new Date(now.getTime() + minute),
    database: database as never,
    input: {
      jobId: claim.id,
      leaseToken: claim.leaseToken,
      outcome: {
        status: "SUCCEEDED",
        expectedTarget: claim.target,
        snapshot: viewerWorkerSnapshot(),
      },
    },
  });
  assert.deepEqual(result, {
    status: "COMPLETED",
    terminalCode: "SNAPSHOT_REPLACED",
    targetProfileId: targetId,
    replayed: false,
  });
  assert.equal(database.jobs[0].status, "COMPLETED");
  assert.equal(database.profile.lzyumiLastLookupAt?.toISOString(), "2026-12-03T00:01:00.000Z");
  assert.equal(database.profile.currentRank, "EMERALD II");

  const replay = await finalizeLzyumiViewerRefreshJob({
    now: new Date(now.getTime() + 2 * minute),
    database: database as never,
    input: {
      jobId: claim.id,
      leaseToken: claim.leaseToken,
      outcome: { status: "FAILED", terminalCode: "INTERNAL_ERROR" },
    },
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.terminalCode, "SNAPSHOT_REPLACED");
});

test("verified Solo-only viewer writes preserve previous Flex evidence and ambiguous snapshots", async () => {
  for (const prior of ["cold", "solo", "placeholder", "rank", "games", "unknown", "contradiction", "id-only", "duplicate"]) {
    const database = new ViewerWorkerFakeDatabase();
    const profile = database.profile;
    if (prior !== "cold") {
      profile.lzyumiLastLookupAt = new Date("2026-11-30T00:00:00Z");
      const rows: unknown[] = [{ type: "Solo/Duo", tier: "GOLD" }];
      if (prior === "rank") rows.push({ type: "Flex", tier: "DIAMOND" });
      if (prior === "placeholder") rows.push({ type: "S15灵活排位", tier: "-", wins: 0, losses: 0 });
      profile.lzyumiRawProfile = { battleInfo: { mapOneInfoList: rows } };
      profile.lzyumiRankedGames = prior === "unknown" ? {} : { flexGames: prior === "games" ? [{ championId: 2 }] : [] };
    }
    const before = structuredClone(profile);
    const claim = await claimNextLzyumiViewerRefreshJob({
      now, leaseMs: 5 * minute, maxConcurrentJobs: 1, database: database as never,
    });
    assert.ok(claim);
    const snapshot = { ...viewerWorkerSnapshot(), observedAt: now.toISOString() };
    snapshot.flexResponse.data = [];
    const rows = snapshot.profileResponse.battleInfo.mapOneInfoList;
    rows[0].type = "Solo/Duo";
    if (prior === "contradiction") snapshot.flexResponse.data = viewerWorkerSnapshot().flexResponse.data;
    if (prior === "id-only") Object.assign(snapshot.flexResponse, { data: [{ gameId: "flex-game" }] });
    if (prior === "duplicate") rows.push({ ...rows[0] });
    const finalize = () => finalizeLzyumiViewerRefreshJob({
      now: new Date(now.getTime() + minute), database: database as never,
      input: { jobId: claim.id, leaseToken: claim.leaseToken, outcome: {
        status: "SUCCEEDED", expectedTarget: claim.target, snapshot,
      } },
    });
    const result = await finalize();
    assert.deepEqual(await finalize(), { ...result, replayed: true });
    if (["cold", "solo", "placeholder"].includes(prior)) {
      assert.equal(result.terminalCode, "SNAPSHOT_REPLACED");
      assert.equal(profile.currentRank, "EMERALD II");
      assert.equal(profile.lzyumiLastLookupAt?.valueOf(), now.valueOf());
      assert.deepEqual((profile.lzyumiRankedGames as { flexGames: unknown[] }).flexGames, []);
    } else {
      assert.equal(result.terminalCode, "PROVIDER_UNAVAILABLE");
      assert.deepEqual(profile, before);
    }
  }
});

test("a verified refresh uses the oldest source observation and rejects impossible or regressing clocks", async () => {
  for (const observedAt of [
    "2026-12-02T23:56:01Z", "2026-12-02T23:56:00Z", "2026-12-02T20:00:00Z",
    "2026-12-03T00:02:00Z", "invalid", "2026-11-29T00:00:00Z",
  ]) {
    const database = new ViewerWorkerFakeDatabase();
    const prior = new Date("2026-11-30T00:00:00Z");
    database.profile.lzyumiLastLookupAt = prior;
    const snapshot = { ...viewerWorkerSnapshot(), observedAt };
    const rows = snapshot.profileResponse.battleInfo.mapOneInfoList;
    rows[0].type = "Solo/Duo";
    rows.push({ ...rows[0], type: "Flex" });
    const claim = await claimNextLzyumiViewerRefreshJob({
      now, leaseMs: 5 * minute, maxConcurrentJobs: 1, database: database as never,
    });
    assert.ok(claim);
    const result = await finalizeLzyumiViewerRefreshJob({
      now: new Date(now.getTime() + minute), database: database as never,
      input: { jobId: claim.id, leaseToken: claim.leaseToken, outcome: {
        status: "SUCCEEDED", expectedTarget: claim.target, snapshot,
      } },
    });
    const accepted = observedAt === "2026-12-02T23:56:01Z";
    assert.equal(result.terminalCode, accepted ? "SNAPSHOT_REPLACED" : "SNAPSHOT_SUPERSEDED");
    assert.equal(database.profile.lzyumiLastLookupAt?.valueOf(), accepted ? Date.parse(observedAt) : prior.valueOf());
  }
});

test("revocation before claim or before commit cancels viewer work without changing quota history", async () => {
  const revocations: Array<(db: ViewerWorkerFakeDatabase) => void> = [
    db => { db.viewer.accountStatus = "SUSPENDED"; },
    db => { db.viewer.verificationStatus = "PENDING_KOOK"; },
    db => { db.viewer.kookId = null; },
    db => { db.viewer.kookId = " \t "; },
    db => { db.viewerMissing = true; },
  ];
  for (const revoke of revocations) {
    const database = new ViewerWorkerFakeDatabase();
    const claimOptions = { now, leaseMs: 5 * minute, maxConcurrentJobs: 1, database: database as never };
    revoke(database);
    assert.equal(await claimNextLzyumiViewerRefreshJob(claimOptions), null);
    assert.equal(database.jobs[0].status, "CANCELLED");
    assert.equal(database.jobs[0].terminalCode, "TARGET_INELIGIBLE");
    assert.equal(database.jobs[0].requestedAt, now);
    assert.equal(database.jobs[0].attemptedAt, null);
    assert.equal(database.jobs[0].attemptCount, 0);
    assert.equal(database.jobs[0].leaseTokenHash, null);

    const processing = new ViewerWorkerFakeDatabase();
    const claim = await claimNextLzyumiViewerRefreshJob({ ...claimOptions, database: processing as never });
    assert.ok(claim);
    assert.equal(JSON.stringify(claim).includes(processing.viewer.id), false);
    assert.equal(JSON.stringify(claim).includes("fixture-link"), false);
    revoke(processing);
    const finalize = () => finalizeLzyumiViewerRefreshJob({
      now: new Date(now.getTime() + minute), database: processing as never,
      input: { jobId: claim.id, leaseToken: claim.leaseToken, outcome: {
        status: "SUCCEEDED", expectedTarget: claim.target, snapshot: viewerWorkerSnapshot(),
      } },
    });
    const cancelled = await finalize();
    assert.deepEqual(cancelled, {
      status: "CANCELLED", terminalCode: "TARGET_INELIGIBLE", targetProfileId: targetId, replayed: false,
    });
    processing.viewer = new ViewerWorkerFakeDatabase().viewer;
    processing.viewerMissing = false;
    assert.deepEqual(await finalize(), { ...cancelled, replayed: true });
    assert.equal(processing.profile.lzyumiLastLookupAt, null);
    assert.equal(processing.profile.lzyumiRawProfile, null);
    assert.equal(processing.jobs[0].attemptedAt, now);
    assert.equal(processing.jobs[0].attemptCount, 1);
  }
});

test("wrong and expired leases cannot replace a snapshot", async () => {
  const wrongTokenDatabase = new ViewerWorkerFakeDatabase();
  const wrongTokenClaim = await claimNextLzyumiViewerRefreshJob({
    now,
    leaseMs: 30_000,
    maxConcurrentJobs: 1,
    database: wrongTokenDatabase as never,
  });
  assert.ok(wrongTokenClaim);
  await assert.rejects(
    finalizeLzyumiViewerRefreshJob({
      now,
      database: wrongTokenDatabase as never,
      input: {
        jobId: wrongTokenClaim.id,
        leaseToken: "b".repeat(64),
        outcome: { status: "FAILED", terminalCode: "INTERNAL_ERROR" },
      },
    }),
    /lease is invalid/,
  );
  assert.equal(wrongTokenDatabase.jobs[0].status, "PROCESSING");

  const expiredDatabase = new ViewerWorkerFakeDatabase();
  const expiredClaim = await claimNextLzyumiViewerRefreshJob({
    now,
    leaseMs: 30_000,
    maxConcurrentJobs: 1,
    database: expiredDatabase as never,
  });
  assert.ok(expiredClaim);
  const expired = await finalizeLzyumiViewerRefreshJob({
    now: new Date(now.getTime() + 30_001),
    database: expiredDatabase as never,
    input: {
      jobId: expiredClaim.id,
      leaseToken: expiredClaim.leaseToken,
      outcome: {
        status: "SUCCEEDED",
        expectedTarget: expiredClaim.target,
        snapshot: viewerWorkerSnapshot(),
      },
    },
  });
  assert.equal(expired.terminalCode, "LEASE_EXPIRED");
  assert.equal(expiredDatabase.profile.lzyumiLastLookupAt, null);
});

test("identity edits and newer owner snapshots win races without mixed writes", async () => {
  const identityDatabase = new ViewerWorkerFakeDatabase();
  const identityClaim = await claimNextLzyumiViewerRefreshJob({
    now,
    leaseMs: 5 * minute,
    maxConcurrentJobs: 1,
    database: identityDatabase as never,
  });
  assert.ok(identityClaim);
  identityDatabase.profile.riotName = "ChangedIdentity";
  const changed = await finalizeLzyumiViewerRefreshJob({
    now: new Date(now.getTime() + minute),
    database: identityDatabase as never,
    input: {
      jobId: identityClaim.id,
      leaseToken: identityClaim.leaseToken,
      outcome: {
        status: "SUCCEEDED",
        expectedTarget: identityClaim.target,
        snapshot: viewerWorkerSnapshot(),
      },
    },
  });
  assert.equal(changed.terminalCode, "TARGET_CHANGED");
  assert.equal(identityDatabase.profile.lzyumiRawProfile, null);

  const ownerDatabase = new ViewerWorkerFakeDatabase();
  const ownerClaim = await claimNextLzyumiViewerRefreshJob({
    now,
    leaseMs: 5 * minute,
    maxConcurrentJobs: 1,
    database: ownerDatabase as never,
  });
  assert.ok(ownerClaim);
  ownerDatabase.profile.lzyumiLastLookupAt = new Date(now.getTime() + 1);
  const superseded = await finalizeLzyumiViewerRefreshJob({
    now: new Date(now.getTime() + minute),
    database: ownerDatabase as never,
    input: {
      jobId: ownerClaim.id,
      leaseToken: ownerClaim.leaseToken,
      outcome: {
        status: "SUCCEEDED",
        expectedTarget: ownerClaim.target,
        snapshot: viewerWorkerSnapshot(),
      },
    },
  });
  assert.equal(superseded.terminalCode, "SNAPSHOT_SUPERSEDED");
  assert.equal(ownerDatabase.profile.lzyumiRawProfile, null);
});

test("provider failure is terminal and preserves the previous snapshot", async () => {
  const database = new ViewerWorkerFakeDatabase();
  database.profile.lzyumiRawProfile = { previous: true };
  const claim = await claimNextLzyumiViewerRefreshJob({
    now,
    leaseMs: 5 * minute,
    maxConcurrentJobs: 1,
    database: database as never,
  });
  assert.ok(claim);
  const failed = await finalizeLzyumiViewerRefreshJob({
    now: new Date(now.getTime() + minute),
    database: database as never,
    input: {
      jobId: claim.id,
      leaseToken: claim.leaseToken,
      outcome: { status: "FAILED", terminalCode: "PROVIDER_UNAVAILABLE" },
    },
  });
  assert.equal(failed.terminalCode, "PROVIDER_UNAVAILABLE");
  assert.deepEqual(database.profile.lzyumiRawProfile, { previous: true });
  assert.equal(database.profile.lzyumiLastLookupAt, null);
});

test("the additive migration is private, bounded, and contains no provider identity", async () => {
  const migration = await readFile(
    "prisma/migrations/20261203023000_add_lzyumi_viewer_refresh_jobs/migration.sql",
    "utf8",
  );
  assert.match(migration, /^BEGIN;/);
  assert.match(migration, /COMMIT;\s*$/);
  assert.equal((migration.match(/ON DELETE RESTRICT/g) ?? []).length, 2);
  assert.match(migration, /WHERE status IN \('PENDING', 'PROCESSING'\)/);
  assert.match(migration, /attempt_count BETWEEN 0 AND 1/);
  assert.match(migration, /lease_token_hash ~ '\^\[0-9a-f\]\{64\}\$'/);
  assert.equal((migration.match(/COALESCE\(attempted_at, requested_at\)/g) ?? []).length, 2);
  assert.match(migration, /REVOKE ALL PRIVILEGES[\s\S]*FROM PUBLIC, anon, authenticated;/);
  assert.doesNotMatch(migration, /open_id|riot_name|provider_payload|raw_payload|signed_url/i);
  assert.doesNotMatch(migration, /^\s*(?:DROP|TRUNCATE|DELETE)\b/im);
});

test("public profile viewer refresh stays server-flagged and separate from the owner action", async () => {
  const [page, view] = await Promise.all([
    readFile("app/(hub)/hub/players/[slug]/page.tsx", "utf8"),
    readFile("components/account/PlayerProfileView.tsx", "utf8"),
  ]);
  assert.match(
    page,
    /viewerRefreshEnabled=\{isLzyumiViewerRefreshEnabled\(\)\}/,
  );
  assert.match(view, /useOwnerWorkerRefresh = isOwnerProfileRoute && ownerWorkerRefreshEnabled/);
  assert.match(view, /useManualRefresh = isOwnerProfileRoute && !useOwnerWorkerRefresh/);
  assert.match(view, /getViewerLzyumiRefreshState/);
  assert.match(view, /router\.refresh\(\)/);
});

const ownerEnvironment = {
  LZYUMI_OWNER_WORKER_REFRESH_ENABLED: "true",
  LZYUMI_VIEWER_REFRESH_MAX_PENDING_JOBS: "1",
  LZYUMI_MANUAL_REFRESH_PERMIT_TTL_MS: "120000",
  LZYUMI_MANUAL_REFRESH_PROFILE_COOLDOWN_MS: "300000",
  LZYUMI_MANUAL_REFRESH_REQUESTER_COOLDOWN_MS: "60000",
  LZYUMI_MANUAL_REFRESH_REQUESTER_WINDOW_MS: "86400000",
  LZYUMI_MANUAL_REFRESH_REQUESTER_MAX_PERMITS: "20",
};

test("owner refresh derives the target without KOOK linkage and protects job status", async () => {
  const database = new ViewerRefreshFakeDatabase();
  const ownerPolicy = readLzyumiOwnerRefreshPolicy(ownerEnvironment);
  const request = { requesterUserId: "target-user", policy: ownerPolicy, now, database: database as never };
  assert.deepEqual(await inspectLzyumiOwnerRefresh(request), { status: "ready", targetProfileId: targetId });
  assert.equal(database.jobs.length, 0);
  const [first, second] = await Promise.all([
    enqueueLzyumiOwnerRefresh(request),
    enqueueLzyumiOwnerRefresh(request),
  ]);
  assert.equal(database.jobs.length, 1);
  assert.deepEqual([first.status, second.status].sort(), ["deduplicated", "queued"]);
  const [job] = database.jobs;
  assert.equal(job.targetProfileId, targetId);
  assert.equal(job.requesterProfileId, targetId);
  assert.equal((await readLzyumiOwnerRefreshJobStatus({
    requesterUserId: "target-user", jobId: job.id, database: database as never,
  })).status, "found");
  assert.deepEqual(await readLzyumiOwnerRefreshJobStatus({
    requesterUserId: "viewer-one-user", jobId: job.id, database: database as never,
  }), { status: "rejected", code: "JOB_UNAVAILABLE" });
  job.status = "COMPLETED";
  assert.equal((await enqueueLzyumiViewerRefresh({
    requesterUserId: "viewer-one-user", targetProfileId: targetId, policy, now, database: database as never,
  })).status, "queued");
});

test("owner and viewer submissions leave one pending owner job in either transaction order", async () => {
  for (const ownerFirst of [true, false]) {
    const database = new ViewerRefreshFakeDatabase();
    const owner = () => enqueueLzyumiOwnerRefresh({
      requesterUserId: "target-user", policy: readLzyumiOwnerRefreshPolicy(ownerEnvironment),
      now, database: database as never,
    });
    const viewer = () => enqueueLzyumiViewerRefresh({
      requesterUserId: "viewer-one-user", targetProfileId: targetId, policy, now, database: database as never,
    });
    const [first, second] = await Promise.all(ownerFirst ? [owner(), viewer()] : [viewer(), owner()]);
    const [own, view] = ownerFirst ? [first, second] : [second, first];
    assert.ok(own.status === "queued" && view.status !== "rejected");
    const pending = database.jobs.filter(job => job.status === "PENDING");
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, own.jobId);
    assert.equal(pending[0].requesterProfileId, targetId);
    assert.equal(pending[0].targetProfileId, targetId);
    if (ownerFirst) {
      assert.equal(view.status, "deduplicated");
      assert.equal(view.jobId, own.jobId);
      assert.equal(database.jobs.length, 1);
    } else {
      assert.equal(database.jobs.length, 2);
      assert.equal(view.status, "queued");
      assert.notEqual(view.jobId, own.jobId);
      const superseded = database.jobs.find(job => job.id === view.jobId);
      assert.equal(superseded?.requesterProfileId, viewerOneId);
      assert.equal(superseded?.status, "CANCELLED");
      assert.equal(superseded?.terminalCode, "SNAPSHOT_SUPERSEDED");
    }
  }
});

test("owner requests replace pending viewer work while retaining its quota history", async () => {
  const database = new ViewerRefreshFakeDatabase();
  const viewer = await enqueueLzyumiViewerRefresh({
    requesterUserId: "viewer-one-user", targetProfileId: targetId, policy, now, database: database as never,
  });
  assert.equal(viewer.status, "queued");
  const [original] = database.jobs;
  const ownerPolicy = readLzyumiOwnerRefreshPolicy(ownerEnvironment);
  const request = { requesterUserId: "target-user", policy: ownerPolicy, now, database: database as never };
  assert.deepEqual(await inspectLzyumiOwnerRefresh(request), { status: "ready", targetProfileId: targetId });
  const promoted = await enqueueLzyumiOwnerRefresh(request);
  assert.equal(promoted.status, "queued");
  assert.equal(database.jobs.length, 2);
  assert.equal(original.requesterProfileId, viewerOneId);
  assert.equal(original.requestedAt, now);
  assert.equal(original.status, "CANCELLED");
  assert.equal(original.terminalCode, "SNAPSHOT_SUPERSEDED");
  assert.ok(promoted.status === "queued" && promoted.jobId !== original.id);

  database.jobs[1].status = "COMPLETED";
  const nextViewer = await enqueueLzyumiViewerRefresh({
    requesterUserId: "viewer-one-user", targetProfileId: targetId, policy, now, database: database as never,
  });
  assert.equal(nextViewer.status, "rejected");
  assert.ok(nextViewer.status === "rejected" && nextViewer.code === "TARGET_COOLDOWN");
});

test("recent legacy owner permits still count against the owner worker cooldown", async () => {
  const database = new ViewerRefreshFakeDatabase();
  database.legacyOwnerPermits.push(new Date(now.getTime() - minute));
  const ownerPolicy = readLzyumiOwnerRefreshPolicy(ownerEnvironment);
  const result = await enqueueLzyumiOwnerRefresh({
    requesterUserId: "target-user", policy: ownerPolicy, now, database: database as never,
  });
  assert.deepEqual(result, {
    status: "rejected",
    code: "TARGET_COOLDOWN",
    retryAt: new Date(now.getTime() + 4 * minute),
  });
  assert.equal(database.jobs.length, 0);
});

test("the worker claims an owner job before viewer work and saves the coherent snapshot", async () => {
  const database = new ViewerWorkerFakeDatabase();
  const olderViewer = database.jobs[0];
  database.jobs.push({
    ...olderViewer,
    id: "00000000-0000-4000-8000-000000000011",
    ownerRequested: true,
    requestedAt: new Date(now.getTime() + minute),
  });
  olderViewer.targetProfileId = viewerOneId;
  const claim = await claimNextLzyumiViewerRefreshJob({
    now: new Date(now.getTime() + minute),
    leaseMs: 5 * minute,
    maxConcurrentJobs: 1,
    allowOwnerJobs: true,
    allowViewerJobs: true,
    database: database as never,
  });
  assert.equal(claim?.id, database.jobs[1].id);
  assert.equal(olderViewer.status, "PENDING");
  assert.ok(claim);
  const finalized = await finalizeLzyumiViewerRefreshJob({
    now: new Date(now.getTime() + minute),
    input: {
      jobId: claim.id,
      leaseToken: claim.leaseToken,
      outcome: { status: "SUCCEEDED", expectedTarget: claim.target, snapshot: viewerWorkerSnapshot() },
    },
    database: database as never,
  });
  assert.equal(finalized.status, "COMPLETED");
  assert.equal(finalized.terminalCode, "SNAPSHOT_REPLACED");
  assert.ok(database.profile.lzyumiLastLookupAt);
});

test("disabled worker modes leave the other mode's pending work unclaimed", async () => {
  const ownerJobs = new ViewerWorkerFakeDatabase();
  ownerJobs.jobs[0].ownerRequested = true;
  const viewerJobs = new ViewerWorkerFakeDatabase();
  const settings = { now, leaseMs: 5 * minute, maxConcurrentJobs: 1 };
  assert.equal(await claimNextLzyumiViewerRefreshJob({
    ...settings, database: ownerJobs as never, allowViewerJobs: true, allowOwnerJobs: false,
  }), null);
  assert.equal(await claimNextLzyumiViewerRefreshJob({
    ...settings, database: viewerJobs as never, allowViewerJobs: false, allowOwnerJobs: true,
  }), null);
  assert.equal(ownerJobs.jobs[0].attemptCount, 0);
  assert.equal(viewerJobs.jobs[0].attemptCount, 0);
});

test("owner endpoint authenticates before allowing requests and the migration binds the owner mode", async () => {
  const [{ GET, POST }, migration, route] = await Promise.all([
    import("../app/api/hub/lzyumi-owner-refresh-jobs/route"),
    readFile("prisma/migrations/20261213000000_add_lzyumi_owner_worker_refresh/migration.sql", "utf8"),
    readFile("app/api/hub/lzyumi-owner-refresh-jobs/route.ts", "utf8"),
  ]);
  const url = "http://localhost/api/hub/lzyumi-owner-refresh-jobs";
  const status = await GET(new Request(url));
  const submit = await POST(new Request(url, { method: "POST", body: '{"targetProfileId":"foreign"}' }));
  assert.equal(status.status, 401);
  assert.equal(submit.status, 401);
  assert.equal(submit.headers.get("cache-control"), "private, no-store");
  assert.match(route, /requesterUserId: account.id/);
  assert.match(route, /await request\.text\(\)/);
  assert.match(migration, /owner_requested BOOLEAN NOT NULL DEFAULT false/);
  assert.ok(migration.includes("CHECK (owner_requested = (requester_profile_id = target_profile_id))"));
});

test("viewer refresh route rejects unauthenticated requests and accepts only targetProfileId", async () => {
  const [{ GET, POST }, source] = await Promise.all([
    import("../app/api/hub/lzyumi-viewer-refresh-jobs/route"),
    readFile("app/api/hub/lzyumi-viewer-refresh-jobs/route.ts", "utf8"),
  ]);
  const [statusResponse, enqueueResponse] = await Promise.all([
    GET(new Request("http://localhost/api/hub/lzyumi-viewer-refresh-jobs")),
    POST(new Request(
      "http://localhost/api/hub/lzyumi-viewer-refresh-jobs",
      { method: "POST" },
    )),
  ]);
  assert.equal(statusResponse.status, 401);
  assert.equal(enqueueResponse.status, 401);
  assert.equal(statusResponse.headers.get("cache-control"), "private, no-store");
  assert.equal(enqueueResponse.headers.get("cache-control"), "private, no-store");
  assert.match(source, /fields\.length !== 1/);
  assert.match(source, /Only targetProfileId is accepted/);
  assert.doesNotMatch(source, /profileResponse|soloResponse|flexResponse|recentStat/);
  assert.doesNotMatch(source, /openId|riotName|riotTag/);
});

test("viewer refresh worker route authenticates before claim or finalization work", async () => {
  const { GET, POST } = await import("../app/api/jobs/lzyumi-viewer-refresh/route");
  const [claim, finalize] = await Promise.all([
    GET(new Request("http://localhost/api/jobs/lzyumi-viewer-refresh")),
    POST(new Request("http://localhost/api/jobs/lzyumi-viewer-refresh", {
      method: "POST",
      body: "{}",
    })),
  ]);
  assert.equal(claim.status, 401);
  assert.equal(finalize.status, 401);
  assert.equal(claim.headers.get("cache-control"), "private, no-store");
  assert.equal(finalize.headers.get("cache-control"), "private, no-store");
});
