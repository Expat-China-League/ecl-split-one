"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");

const identity = { nameInfoNew: "member#fixture", openId: "fixture-open-id", areaId: 1, mapOneInfoList: [] };
const jobPath = "/api/jobs/lzyumi-viewer-refresh";

async function runOwnerWorker(t, { profileMiss = 2, rankedOpenId = identity.openId } = {}) {
  const attempts = [];
  let claim = {
    id: "fixture-job",
    leaseToken: "f".repeat(64),
    target: { profileId: "fixture-profile", riotName: "member", riotTag: "fixture", chinaServerId: 1, openId: identity.openId, expectedLastLookupAt: null },
  };
  let complete;
  const finished = new Promise((resolve) => { complete = resolve; });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    let reply;

    if (url.pathname === jobPath && req.method === "GET") {
      reply = { job: claim };
      claim = null;
    } else if (url.pathname === jobPath && req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      complete(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      reply = { result: {} };
    } else if (url.pathname === "/lzyumi/lol/info") {
      const filter = Number(url.searchParams.get("filter"));
      const nickname = url.searchParams.get("nickname").replaceAll("*~*~*", "#");
      const openId = url.searchParams.get("openId");
      attempts.push({ filter, nickname, openId });
      if (nickname === identity.nameInfoNew) {
        const battleInfo = filter === 1 ? identity : { ...identity, openId: rankedOpenId };
        reply = { code: 1, battleInfo, data: [{ gameId: `fixture-game-${filter}` }] };
      } else if (openId) {
        reply = { code: 1, battleInfo: { openId: "unverified-open-id", areaId: 1 }, data: [] };
      } else {
        reply = { code: filter === 1 ? profileMiss : 2 };
      }
    } else if (url.pathname === "/lzyumi/lol/info/getPlayerRecentStat") {
      reply = { code: 1, data: { recentState: {} } };
    } else {
      reply = { job: null };
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const child = spawn(process.execPath, ["worker.js"], {
    cwd: path.resolve(__dirname, ".."),
    env: {
      ...process.env,
      ECL_SITE_URL: base,
      ECL_REPORT_ENGINE_SECRET: "synthetic-job-credential",
      ECL_FEATURE_FLAG_PROVIDER: "environment",
      CHINA_STATS_BROKER_ENABLED: "false",
      LZYUMI_VIEWER_REFRESH_ENABLED: "false",
      LZYUMI_OWNER_WORKER_REFRESH_ENABLED: "true",
      REPORT_ENGINE_MATCH_SOURCE: "lzyumi",
      REPORT_ENGINE_LZYUMI_BASE: `${base}/lzyumi/lol`,
      REPORT_ENGINE_LZYUMI_TOKENSTR: "synthetic-provider-credential",
      REPORT_ENGINE_FETCH_MODE: "direct",
      REPORT_ENGINE_POLL_MS: "20",
      NO_PROXY: "127.0.0.1",
    },
    stdio: "ignore",
  });
  const stopped = new Promise((resolve) => child.once("close", resolve));
  let timer;
  t.after(async () => {
    clearTimeout(timer);
    child.kill();
    await stopped;
    await new Promise((resolve) => server.close(resolve));
  });
  const payload = await Promise.race([
    finished,
    stopped.then(() => { throw new Error("Owner worker stopped before finalizing the refresh."); }),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Owner worker did not finalize the refresh.")), 5_000); }),
  ]);
  return { attempts, outcome: payload.outcome };
}

test("owner-only worker refresh follows verified full Riot ID after profile and queue misses", async (t) => {
  const { attempts, outcome } = await runOwnerWorker(t);
  assert.deepEqual(attempts.filter(({ filter }) => filter === 1).map(({ nickname }) => nickname), ["member", identity.nameInfoNew]);
  for (const filter of [2, 3]) {
    assert.deepEqual(attempts.filter((entry) => entry.filter === filter).map(({ nickname, openId }) => [nickname, openId]), [
      ["", identity.openId], ["member", ""], [identity.nameInfoNew, ""],
    ]);
  }
  assert.equal(outcome.status, "SUCCEEDED");
  assert.equal(outcome.snapshot.soloResponse.data[0].gameId, "fixture-game-2");
  assert.equal(outcome.snapshot.flexResponse.data[0].gameId, "fixture-game-3");
});

test("refresh does not try a full Riot ID after a provider authentication failure", async (t) => {
  const { attempts, outcome } = await runOwnerWorker(t, { profileMiss: 6 });
  assert.deepEqual(attempts, [{ filter: 1, nickname: "member", openId: "" }]);
  assert.equal(outcome.status, "FAILED");
});

test("ranked full Riot ID responses with another OpenID cannot replace the snapshot", async (t) => {
  const { outcome } = await runOwnerWorker(t, { rankedOpenId: "other-open-id" });
  assert.deepEqual(outcome, { status: "FAILED", terminalCode: "PROVIDER_UNAVAILABLE" });
});
