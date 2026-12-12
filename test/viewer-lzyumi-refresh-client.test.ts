import assert from "node:assert/strict";
import test from "node:test";

import {
  getViewerLzyumiRefreshState,
  startViewerLzyumiRefresh,
} from "../components/account/viewer-lzyumi-refresh";

const targetProfileId = "11111111-1111-4111-8111-111111111111";
const jobId = "22222222-2222-4222-8222-222222222222";
const accessToken = "synthetic-viewer-access-token";

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("viewer eligibility check sends only target ID and bearer auth", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return json({ ok: true, state: "ready", targetProfileId });
  };

  const result = await getViewerLzyumiRefreshState({
    targetProfileId,
    accessToken,
    fetcher,
  });

  assert.deepEqual(result, { status: "ready" });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    `/api/hub/lzyumi-viewer-refresh-jobs?targetProfileId=${targetProfileId}`,
  );
  assert.deepEqual(calls[0].init?.headers, { Authorization: `Bearer ${accessToken}` });
  assert.equal(calls[0].init?.body, undefined);
});

test("viewer enqueue submits only the public target profile ID", async () => {
  let body: Record<string, unknown> | null = null;
  const fetcher: typeof fetch = async (_input, init) => {
    body = JSON.parse(String(init?.body));
    return json({
      ok: true,
      state: "queued",
      jobId,
      targetProfileId,
      jobStatus: "PENDING",
    }, 202);
  };

  const result = await startViewerLzyumiRefresh({
    targetProfileId,
    accessToken,
    fetcher,
  });

  assert.deepEqual(result, { status: "queued", jobId });
  assert.deepEqual(body, { targetProfileId });
});

test("viewer polling accepts only the bounded completed snapshot state", async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    calls.push(String(input));
    return json({
      ok: true,
      state: "success",
      jobId,
      targetProfileId,
      jobStatus: "COMPLETED",
      terminalCode: "SNAPSHOT_REPLACED",
    });
  };

  const result = await getViewerLzyumiRefreshState({
    targetProfileId,
    jobId,
    accessToken,
    fetcher,
  });

  assert.deepEqual(result, { status: "success", jobId });
  assert.equal(
    calls[0],
    `/api/hub/lzyumi-viewer-refresh-jobs?targetProfileId=${targetProfileId}&jobId=${jobId}`,
  );
});

test("viewer cooldown and terminal provider failure preserve the prior snapshot", async () => {
  const cooldownFetcher: typeof fetch = async () => json({
    ok: false,
    code: "TARGET_COOLDOWN",
    retryAt: "2026-12-03T01:00:00.000Z",
  }, 429);
  assert.deepEqual(await startViewerLzyumiRefresh({
    targetProfileId,
    accessToken,
    fetcher: cooldownFetcher,
  }), {
    status: "cooldown",
    code: "TARGET_COOLDOWN",
    retryAt: "2026-12-03T01:00:00.000Z",
    message: "Refresh is on cooldown. Try again after the displayed time.",
  });

  const unavailableFetcher: typeof fetch = async () => json({
    ok: true,
    state: "unavailable",
    jobId,
    targetProfileId,
    jobStatus: "FAILED",
    terminalCode: "PROVIDER_UNAVAILABLE",
  });
  assert.deepEqual(await getViewerLzyumiRefreshState({
    targetProfileId,
    jobId,
    accessToken,
    fetcher: unavailableFetcher,
  }), {
    status: "unavailable",
    code: "PROVIDER_UNAVAILABLE",
    retryAt: null,
    message: "ECL.GG could not update this profile. The previous snapshot was kept.",
  });
});

test("ineligible viewers never receive an actionable refresh state", async () => {
  const fetcher: typeof fetch = async () => json({
    ok: false,
    code: "REQUESTER_INELIGIBLE",
  }, 403);

  assert.deepEqual(await getViewerLzyumiRefreshState({
    targetProfileId,
    accessToken,
    fetcher,
  }), { status: "hidden", code: "REQUESTER_INELIGIBLE" });
});

test("client rejects a success response bound to a different target", async () => {
  const fetcher: typeof fetch = async () => json({
    ok: true,
    state: "success",
    jobId,
    targetProfileId: "33333333-3333-4333-8333-333333333333",
    jobStatus: "COMPLETED",
    terminalCode: "SNAPSHOT_REPLACED",
  });

  const result = await getViewerLzyumiRefreshState({
    targetProfileId,
    jobId,
    accessToken,
    fetcher,
  });
  assert.equal(result.status, "failure");
  if (result.status === "failure") {
    assert.equal(result.code, "INVALID_VIEWER_REFRESH_RESPONSE");
  }
});

test("owner worker refresh uses the owner endpoint without sending a target", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    if (init?.method === "POST") {
      return json({ ok: true, state: "queued", jobId, targetProfileId }, 202);
    }
    if (url.includes("?jobId=")) {
      return json({
        ok: true,
        state: "success",
        jobId,
        targetProfileId,
        jobStatus: "COMPLETED",
        terminalCode: "SNAPSHOT_REPLACED",
      });
    }
    return json({ ok: true, state: "ready", targetProfileId });
  };
  const options = { scope: "owner" as const, targetProfileId, accessToken, fetcher };

  assert.deepEqual(await getViewerLzyumiRefreshState(options), { status: "ready" });
  assert.deepEqual(await startViewerLzyumiRefresh(options), { status: "queued", jobId });
  assert.deepEqual(await getViewerLzyumiRefreshState({ ...options, jobId }), { status: "success", jobId });
  assert.deepEqual(calls.map(({ url }) => url), [
    "/api/hub/lzyumi-owner-refresh-jobs",
    "/api/hub/lzyumi-owner-refresh-jobs",
    `/api/hub/lzyumi-owner-refresh-jobs?jobId=${jobId}`,
  ]);
  assert.equal(calls[1].init?.method, "POST");
  for (const { init } of calls) {
    assert.equal(init?.body, undefined);
    assert.deepEqual(init?.headers, { Authorization: `Bearer ${accessToken}` });
  }
});

test("the owner client rejects a completed refresh bound to another profile", async () => {
  const fetcher: typeof fetch = async () => json({
    ok: true,
    state: "success",
    jobId,
    targetProfileId: "33333333-3333-4333-8333-333333333333",
    jobStatus: "COMPLETED",
    terminalCode: "SNAPSHOT_REPLACED",
  });
  const result = await getViewerLzyumiRefreshState({
    scope: "owner",
    targetProfileId,
    jobId,
    accessToken,
    fetcher,
  });

  assert.equal(result.status, "failure");
  if (result.status === "failure") assert.equal(result.code, "INVALID_VIEWER_REFRESH_RESPONSE");
});
