import { NextResponse } from "next/server";
import { getAccountFromRequest } from "@/lib/account-auth";
import { rejectForeignProfileRequest } from "@/lib/private-profile-response";
import {
  enqueueLzyumiViewerRefresh,
  inspectLzyumiViewerRefresh,
  LzyumiViewerRefreshConfigurationError,
  readLzyumiViewerRefreshJobStatus,
  readLzyumiViewerRefreshPolicy,
} from "@/lib/lzyumi-viewer-refresh-runtime";

export const dynamic = "force-dynamic";
export const preferredRegion = "icn1";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PRIVATE_NO_STORE = { "Cache-Control": "private, no-store" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: PRIVATE_NO_STORE });
}

function rejectionStatus(code: string) {
  if (code === "REQUESTER_UNAVAILABLE" || code === "REQUESTER_INELIGIBLE") return 403;
  if (code === "TARGET_UNAVAILABLE" || code === "JOB_UNAVAILABLE") return 404;
  if (
    code === "TARGET_COOLDOWN" ||
    code === "TARGET_BUDGET_EXHAUSTED" ||
    code === "REQUESTER_COOLDOWN" ||
    code === "REQUESTER_BUDGET_EXHAUSTED"
  ) return 429;
  if (code === "QUEUE_FULL") return 503;
  return 409;
}

export async function GET(request: Request) {
  const rejected = rejectForeignProfileRequest(request);
  if (rejected) return rejected;
  const account = await getAccountFromRequest(request);
  if (!account) return json({ message: "Not authenticated" }, 401);

  const url = new URL(request.url);
  const fields = [...new Set(url.searchParams.keys())];
  if (
    fields.some((field) => field !== "targetProfileId" && field !== "jobId") ||
    url.searchParams.getAll("targetProfileId").length !== 1 ||
    url.searchParams.getAll("jobId").length > 1
  ) {
    return json({ message: "Only targetProfileId and optional jobId are accepted" }, 400);
  }
  const targetProfileId = url.searchParams.get("targetProfileId")?.trim() ?? "";
  const jobId = url.searchParams.get("jobId")?.trim() ?? "";
  if (!UUID.test(targetProfileId) || (jobId && !UUID.test(jobId))) {
    return json({ message: "Invalid viewer refresh status request" }, 400);
  }

  try {
    const policy = readLzyumiViewerRefreshPolicy();
    if (jobId) {
      const result = await readLzyumiViewerRefreshJobStatus({
        requesterUserId: account.id,
        targetProfileId,
        jobId,
      });
      if (result.status === "rejected") {
        return json({ ok: false, code: result.code }, rejectionStatus(result.code));
      }
      const state = result.jobStatus === "PENDING"
        ? "queued"
        : result.jobStatus === "PROCESSING"
          ? "refreshing"
          : result.jobStatus === "COMPLETED"
            ? "success"
            : "unavailable";
      return json({
        ok: true,
        state,
        jobId: result.jobId,
        targetProfileId: result.targetProfileId,
        jobStatus: result.jobStatus,
        terminalCode: result.terminalCode,
      });
    }

    const result = await inspectLzyumiViewerRefresh({
      requesterUserId: account.id,
      targetProfileId,
      policy,
    });
    if (result.status === "ready") {
      return json({ ok: true, state: "ready", targetProfileId: result.targetProfileId });
    }
    if (result.status === "active") {
      return json({
        ok: true,
        state: result.jobStatus === "PENDING" ? "queued" : "refreshing",
        jobId: result.jobId,
        targetProfileId: result.targetProfileId,
        jobStatus: result.jobStatus,
      });
    }
    return json({
      ok: false,
      code: result.code,
      retryAt: result.retryAt?.toISOString() ?? null,
    }, rejectionStatus(result.code));
  } catch (error) {
    if (error instanceof LzyumiViewerRefreshConfigurationError) {
      return json({ ok: false, code: "VIEWER_REFRESH_UNAVAILABLE" }, 503);
    }
    throw error;
  }
}

export async function POST(request: Request) {
  const rejected = rejectForeignProfileRequest(request);
  if (rejected) return rejected;
  const account = await getAccountFromRequest(request);
  if (!account) {
    return json({ message: "Not authenticated" }, 401);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ message: "Invalid JSON" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ message: "Invalid request" }, 400);
  }
  const fields = Object.keys(body);
  if (fields.length !== 1 || fields[0] !== "targetProfileId") {
    return json({ message: "Only targetProfileId is accepted" }, 400);
  }
  const targetProfileId = typeof (body as { targetProfileId?: unknown }).targetProfileId === "string"
    ? (body as { targetProfileId: string }).targetProfileId.trim()
    : "";
  if (!UUID.test(targetProfileId)) {
    return json({ message: "Invalid target profile" }, 400);
  }

  try {
    const result = await enqueueLzyumiViewerRefresh({
      requesterUserId: account.id,
      targetProfileId,
      policy: readLzyumiViewerRefreshPolicy(),
    });
    if (result.status === "rejected") {
      return json({
        ok: false,
        code: result.code,
        retryAt: result.retryAt?.toISOString() ?? null,
      }, rejectionStatus(result.code));
    }
    return json({
      ok: true,
      state: result.status,
      jobId: result.jobId,
      targetProfileId: result.targetProfileId,
      jobStatus: result.jobStatus,
    }, result.status === "queued" ? 202 : 200);
  } catch (error) {
    if (error instanceof LzyumiViewerRefreshConfigurationError) {
      return json({
        ok: false,
        code: "VIEWER_REFRESH_UNAVAILABLE",
      }, 503);
    }
    throw error;
  }
}
