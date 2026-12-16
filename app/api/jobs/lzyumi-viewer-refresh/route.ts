import { NextResponse } from "next/server";
import { unauthorizedReportWorker } from "@/lib/inhouse-report-jobs";
import { isLzyumiOwnerWorkerRefreshEnabled } from "@/lib/lzyumi-viewer-refresh-runtime";
import {
  claimNextLzyumiViewerRefreshJob,
  finalizeLzyumiViewerRefreshJob,
  isLzyumiViewerRefreshWorkerEnabled,
  LzyumiViewerRefreshLeaseError,
  readLzyumiViewerRefreshWorkerPolicy,
  type LzyumiViewerRefreshFinalizeInput,
} from "@/lib/lzyumi-viewer-refresh-worker-runtime";

export const dynamic = "force-dynamic";
export const preferredRegion = ["sin1", "hkg1", "nrt1", "icn1"];

const MAX_FINALIZE_BODY_BYTES = 512 * 1024;
const PRIVATE_NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };

function json(body: unknown, init?: { status?: number }) {
  return NextResponse.json(body, {
    ...init,
    headers: PRIVATE_NO_STORE_HEADERS,
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function readJsonBody(request: Request) {
  const declaredSize = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredSize) && declaredSize > MAX_FINALIZE_BODY_BYTES) {
    throw new Error("BODY_TOO_LARGE");
  }
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > MAX_FINALIZE_BODY_BYTES) {
    throw new Error("BODY_TOO_LARGE");
  }
  return JSON.parse(text) as unknown;
}

function parseFinalizeInput(value: unknown): LzyumiViewerRefreshFinalizeInput | null {
  const body = asRecord(value);
  const outcome = asRecord(body?.outcome);
  if (
    !body ||
    typeof body.jobId !== "string" ||
    typeof body.leaseToken !== "string" ||
    !outcome ||
    typeof outcome.status !== "string"
  ) return null;

  if (outcome.status === "FAILED") {
    if (![
      "PROVIDER_UNAVAILABLE",
      "IDENTITY_MISMATCH",
      "INTERNAL_ERROR",
    ].includes(String(outcome.terminalCode))) return null;
    return {
      jobId: body.jobId,
      leaseToken: body.leaseToken,
      outcome: {
        status: "FAILED",
        terminalCode: outcome.terminalCode as
          | "PROVIDER_UNAVAILABLE"
          | "IDENTITY_MISMATCH"
          | "INTERNAL_ERROR",
      },
    };
  }

  const expectedTarget = asRecord(outcome.expectedTarget);
  const snapshot = asRecord(outcome.snapshot);
  if (
    outcome.status !== "SUCCEEDED" ||
    !expectedTarget ||
    typeof expectedTarget.profileId !== "string" ||
    typeof expectedTarget.riotName !== "string" ||
    typeof expectedTarget.riotTag !== "string" ||
    typeof expectedTarget.chinaServerId !== "number" ||
    typeof expectedTarget.openId !== "string" ||
    !(typeof expectedTarget.expectedLastLookupAt === "string" ||
      expectedTarget.expectedLastLookupAt === null) ||
    !snapshot ||
    (snapshot.observedAt !== undefined && typeof snapshot.observedAt !== "string") ||
    !("profileResponse" in snapshot) ||
    !("soloResponse" in snapshot) ||
    !("flexResponse" in snapshot)
  ) return null;

  return {
    jobId: body.jobId,
    leaseToken: body.leaseToken,
    outcome: {
      status: "SUCCEEDED",
      expectedTarget: {
        profileId: expectedTarget.profileId,
        riotName: expectedTarget.riotName,
        riotTag: expectedTarget.riotTag,
        chinaServerId: expectedTarget.chinaServerId,
        openId: expectedTarget.openId,
        expectedLastLookupAt: expectedTarget.expectedLastLookupAt,
      },
      snapshot: {
        ...(typeof snapshot.observedAt === "string" ? { observedAt: snapshot.observedAt } : {}),
        profileResponse: snapshot.profileResponse,
        soloResponse: snapshot.soloResponse,
        flexResponse: snapshot.flexResponse,
        recentStat: snapshot.recentStat,
      },
    },
  };
}

export async function GET(request: Request) {
  if (unauthorizedReportWorker(request)) {
    return json({ message: "Unauthorized" }, { status: 401 });
  }
  const allowViewerJobs = isLzyumiViewerRefreshWorkerEnabled();
  const allowOwnerJobs = isLzyumiOwnerWorkerRefreshEnabled();
  if (!allowViewerJobs && !allowOwnerJobs) {
    return json({ ok: true, job: null });
  }

  try {
    const policy = readLzyumiViewerRefreshWorkerPolicy();
    const job = await claimNextLzyumiViewerRefreshJob({
      leaseMs: policy.leaseMs,
      maxConcurrentJobs: policy.maxConcurrentJobs,
      allowViewerJobs,
      allowOwnerJobs,
    });
    return json({ ok: true, job });
  } catch {
    console.error("Viewer refresh claim failed.");
    return json(
      { ok: false, message: "Viewer refresh claim failed." },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  if (unauthorizedReportWorker(request)) {
    return json({ message: "Unauthorized" }, { status: 401 });
  }

  let parsed: LzyumiViewerRefreshFinalizeInput | null = null;
  try {
    parsed = parseFinalizeInput(await readJsonBody(request));
  } catch (error) {
    const status = error instanceof Error && error.message === "BODY_TOO_LARGE"
      ? 413
      : 400;
    return json(
      { ok: false, message: status === 413 ? "Payload too large." : "Invalid JSON body." },
      { status },
    );
  }
  if (!parsed) {
    return json(
      { ok: false, message: "Invalid viewer refresh finalization." },
      { status: 400 },
    );
  }

  try {
    const result = await finalizeLzyumiViewerRefreshJob({ input: parsed });
    return json({ ok: true, result });
  } catch (error) {
    console.error("Viewer refresh finalization failed.");
    return json(
      { ok: false, message: "Viewer refresh finalization failed." },
      { status: error instanceof LzyumiViewerRefreshLeaseError ? 409 : 500 },
    );
  }
}
