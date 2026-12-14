"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const test = require("node:test");

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => {
        if (error) reject(error);
        else resolve(address.port);
      });
    });
  });
}

function waitForListening(child, { expectStartupLogin = false, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      reject(new Error(`Broker-only worker did not start. stderr: ${stderr}`));
    }, timeoutMs);
    function checkStartup() {
      if (stdout.includes("Game Finder broker listening")
          && (!expectStartupLogin || stderr.includes("Lzyumi browser startup login failed."))) {
        clearTimeout(timeout);
        resolve();
      }
    }
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      checkStartup();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      checkStartup();
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Broker-only worker exited with code ${code}. stderr: ${stderr}`));
    });
  });
}

async function checkBrokerOnly(t, command, { deepward = false } = {}) {
  const port = await reservePort();
  const child = spawn(process.execPath, ["worker.js", command], {
    cwd: path.resolve(__dirname, ".."),
    env: {
      ...process.env,
      ECL_FEATURE_FLAG_PROVIDER: "environment",
      CHINA_STATS_BROKER_ENABLED: "true",
      CHINA_STATS_BROKER_SECRET: "synthetic-broker-only-secret",
      ECL_JOB_SECRET: "",
      ECL_KOOK_BOT_SECRET: "",
      ECL_REPORT_ENGINE_SECRET: "",
      REPORT_ENGINE_DEEPWARD_RANKED_SECRET: deepward ? "synthetic-deepward-secret" : "",
      REPORT_ENGINE_FETCH_MODE: "browser",
      REPORT_ENGINE_LZYUMI_TOKENSTR: "",
      REPORT_ENGINE_LZYUMI_LOGIN_ID: "synthetic-provider-id",
      REPORT_ENGINE_LZYUMI_LOGIN_PASSWORD: "synthetic-provider-password",
      REPORT_ENGINE_BROWSER_EXECUTABLE_PATH: path.join(__filename, "missing-browser"),
      REPORT_ENGINE_LZYUMI_PROFILE_DIR: path.join(__filename, "test-profile"),
      PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill());

  await waitForListening(child, { expectStartupLogin: deepward });
  const response = await fetch(`http://127.0.0.1:${port}/game-finder/search`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), {
    code: "unauthorized",
    message: "Unauthorized.",
  });
  if (deepward) {
    const ranked = await fetch(`http://127.0.0.1:${port}/deepward/ranked`, { method: "POST" });
    assert.equal(ranked.status, 401);
  }
}

for (const command of ["--serve-game-finder-broker", "--serve-china-stats-broker"]) {
  test(`${command} serves Game Finder without report or database credentials`, (t) => checkBrokerOnly(t, command));
}

test("broker-only mode starts VIP login for Deepward without report credentials", (t) =>
  checkBrokerOnly(t, "--serve-game-finder-broker", { deepward: true }));
