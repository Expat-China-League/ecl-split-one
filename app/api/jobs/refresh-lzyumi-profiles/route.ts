import { NextResponse } from "next/server";
import {
  LZYUMI_REFRESH_INTERVAL_MS,
} from "@/lib/account-stats-refresh";
import {
  enqueueDueLzyumiRefreshes,
  getLzyumiRefreshQueueSnapshot,
  processLzyumiRefreshQueue,
} from "@/lib/lzyumi-refresh-queue";
import { verifiedDeadline } from "@/lib/verified-refresh-budget";
import { allowsProfileRefresh, unsupportedRead } from "@/lib/verified-facts-policy";

export const dynamic = "force-dynamic";
export const maxDuration = 120;
export const preferredRegion = ["sin1", "hkg1", "nrt1", "icn1"];

const DEFAULT_BATCH_LIMIT = 25;
const MAX_BATCH_LIMIT = 50;

function isUnauthorized(request: Request) {
  const expectedSecret = process.env.ECL_JOB_SECRET ?? process.env.ECL_KOOK_BOT_SECRET;
  const suppliedSecret =
    request.headers.get("x-ecl-job-secret") ??
    request.headers.get("x-ecl-kook-secret");

  return !expectedSecret || suppliedSecret !== expectedSecret;
}

function getBatchLimit(request: Request) {
  const url = new URL(request.url);
  const parsed = Number(url.searchParams.get("limit"));

  if (!Number.isInteger(parsed) || parsed <= 0) return DEFAULT_BATCH_LIMIT;

  return Math.min(parsed, MAX_BATCH_LIMIT);
}

export async function GET(request: Request) {
  if (isUnauthorized(request)) {
    return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
  }
  if (!allowsProfileRefresh()) return unsupportedRead();

  try {
    const deadline = verifiedDeadline();
    const batchLimit = getBatchLimit(request);
    const enqueued = await enqueueDueLzyumiRefreshes(batchLimit);
    const results = await processLzyumiRefreshQueue(batchLimit, deadline, request.signal);
    const queue = await getLzyumiRefreshQueueSnapshot();

    const pending = results.filter(result => "pending" in result && result.pending).length;
    const skipped = results.filter(result => result.ok && "skipped" in result && result.skipped).length;
    const refreshed = results.filter(result => result.ok).length - skipped;
    const failed = results.length - refreshed - skipped - pending;

    return NextResponse.json({
      ok: true,
      staleWindowHours: LZYUMI_REFRESH_INTERVAL_MS / (1000 * 60 * 60),
      batchLimit,
      enqueued,
      selected: results.length,
      refreshed,
      skipped,
      pending,
      failed,
      queue,
      results,
    });
  } catch (error) {
    console.error("GET /api/jobs/refresh-lzyumi-profiles error:", error);
    return NextResponse.json(
      {
        ok: false,
        message: error instanceof Error ? error.message : "Unknown refresh job error.",
      },
      { status: 500 },
    );
  }
}

export const POST = GET;

