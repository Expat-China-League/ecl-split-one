import { NextResponse } from "next/server";
import { getAccountFromRequest } from "@/lib/account-auth";
import { rejectForeignProfileRequest } from "@/lib/private-profile-response";
import { LzyumiRefreshPermitConfigurationError } from "@/lib/lzyumi-refresh-permit-runtime";
import {
  enqueueLzyumiOwnerRefresh,
  inspectLzyumiOwnerRefresh,
  readLzyumiOwnerRefreshJobStatus,
  readLzyumiOwnerRefreshPolicy,
} from "@/lib/lzyumi-owner-refresh-runtime";
import { LzyumiViewerRefreshConfigurationError } from "@/lib/lzyumi-viewer-refresh-runtime";

export const dynamic = "force-dynamic";
export const preferredRegion = "icn1";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PRIVATE_NO_STORE = { "Cache-Control": "private, no-store" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: PRIVATE_NO_STORE });
}

function rejectionStatus(code: string) {
  if (code === "REQUESTER_UNAVAILABLE" || code === "REQUESTER_INELIGIBLE" || code === "OWNER_ONLY") return 403;
  if (code === "TARGET_UNAVAILABLE" || code === "JOB_UNAVAILABLE") return 404;
  if (code === "TARGET_COOLDOWN" || code === "REQUESTER_COOLDOWN" || code === "REQUESTER_BUDGET_EXHAUSTED") return 429;
  if (code === "QUEUE_FULL") return 503;
  return 409;
}

function unavailable(error: unknown) {
  if (
    error instanceof LzyumiViewerRefreshConfigurationError ||
    error instanceof LzyumiRefreshPermitConfigurationError
  ) {
    return json({ ok: false, code: "VIEWER_REFRESH_UNAVAILABLE" }, 503);
  }
  throw error;
}

export async function GET(request: Request) {
  const rejected = rejectForeignProfileRequest(request);
  if (rejected) return rejected;
  const account = await getAccountFromRequest(request);
  if (!account) return json({ message: "Not authenticated" }, 401);

  const search = new URL(request.url).searchParams;
  const jobId = search.get("jobId")?.trim() ?? "";
  if (
    [...search.keys()].some((key) => key !== "jobId") ||
    search.getAll("jobId").length > 1 ||
    (search.has("jobId") && !UUID.test(jobId))
  ) {
    return json({ message: "Only an optional jobId is accepted" }, 400);
  }

  try {
    const policy = readLzyumiOwnerRefreshPolicy();
    if (jobId) {
      const result = await readLzyumiOwnerRefreshJobStatus({ requesterUserId: account.id, jobId });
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

    const result = await inspectLzyumiOwnerRefresh({ requesterUserId: account.id, policy });
    if (result.status === "rejected") {
      return json({ ok: false, code: result.code, retryAt: result.retryAt?.toISOString() ?? null }, rejectionStatus(result.code));
    }
    if (result.status === "ready") {
      return json({ ok: true, state: "ready", targetProfileId: result.targetProfileId });
    }
    return json({
      ok: true,
      state: result.jobStatus === "PENDING" ? "queued" : "refreshing",
      jobId: result.jobId,
      targetProfileId: result.targetProfileId,
      jobStatus: result.jobStatus,
    });
  } catch (error) {
    return unavailable(error);
  }
}

export async function POST(request: Request) {
  const rejected = rejectForeignProfileRequest(request);
  if (rejected) return rejected;
  const account = await getAccountFromRequest(request);
  if (!account) return json({ message: "Not authenticated" }, 401);

  // The target is derived from the authenticated account. The request has no input fields.
  if (new URL(request.url).search || (await request.text().catch(() => null)) !== "") {
    return json({ message: "This endpoint does not accept an input body or query parameters" }, 400);
  }

  try {
    const result = await enqueueLzyumiOwnerRefresh({
      requesterUserId: account.id,
      policy: readLzyumiOwnerRefreshPolicy(),
    });
    if (result.status === "rejected") {
      return json({ ok: false, code: result.code, retryAt: result.retryAt?.toISOString() ?? null }, rejectionStatus(result.code));
    }
    return json({
      ok: true,
      state: result.jobStatus === "PENDING" ? "queued" : "refreshing",
      jobId: result.jobId,
      targetProfileId: result.targetProfileId,
      jobStatus: result.jobStatus,
    }, result.status === "queued" ? 202 : 200);
  } catch (error) {
    return unavailable(error);
  }
}
