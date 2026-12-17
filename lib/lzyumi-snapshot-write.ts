import type { Prisma } from "@prisma/client";

export type LzyumiSnapshotWriteTarget = {
  id: string;
  riotName: string;
  riotTag: string;
  chinaServerId: number | null;
  openId: string | null;
  lzyumiLastLookupAt: Date | null;
};

type LzyumiSnapshotWriteDatabase = Pick<Prisma.TransactionClient, "accountProfile">;

function sameDate(left: Date | null, right: Date | null) {
  return left?.getTime() === right?.getTime();
}

export function isSameLzyumiSnapshotWriteTarget(
  current: LzyumiSnapshotWriteTarget,
  expected: LzyumiSnapshotWriteTarget,
) {
  return current.id === expected.id &&
    current.riotName === expected.riotName &&
    current.riotTag === expected.riotTag &&
    current.chinaServerId === expected.chinaServerId &&
    current.openId === expected.openId &&
    sameDate(current.lzyumiLastLookupAt, expected.lzyumiLastLookupAt);
}

export function lzyumiSnapshotWriteWhere(
  target: LzyumiSnapshotWriteTarget,
): Prisma.AccountProfileWhereInput {
  return {
    id: target.id,
    riotName: target.riotName,
    riotTag: target.riotTag,
    chinaServerId: target.chinaServerId,
    openId: target.openId,
    lzyumiLastLookupAt: target.lzyumiLastLookupAt,
  };
}

export async function replaceLzyumiSnapshotIfCurrent({
  database,
  target,
  data,
  attempt,
}: {
  database: LzyumiSnapshotWriteDatabase;
  attempt?: { id: string; startedAt: Date };
  target: LzyumiSnapshotWriteTarget;
  data: Prisma.AccountProfileUpdateManyMutationInput;
}) {
  const result = await database.accountProfile.updateMany({
    where: {
      ...lzyumiSnapshotWriteWhere(target),
      ...(attempt && {
        accountStatus: "ACTIVE",
        verificationStatus: "VERIFIED",
        lzyumiRefreshQueue: { is: {
          id: attempt.id, status: "VERIFYING", lastAttemptAt: attempt.startedAt,
          nextAttemptAt: { gt: new Date() },
        } },
      }),
    },
    data,
  });

  return result.count === 1;
}

export function parseLzyumiSnapshotVersion(value: unknown) {
  if (value === null) return { ok: true as const, value: null };
  if (typeof value !== "string" || !value.trim()) {
    return { ok: false as const };
  }

  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return { ok: false as const };

  return { ok: true as const, value: parsed };
}
