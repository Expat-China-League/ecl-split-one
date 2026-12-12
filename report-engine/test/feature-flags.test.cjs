"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const {
  featureFlagRegistry,
  resolveBooleanFeatureFlag,
} = require("../feature-flags/runtime.cjs");
const { createFeatureFlagProvider } = require("../feature-flags/provider.cjs");

test("report engine consumes the canonical feature flag registry from its deployable package", () => {
  const packageRoot = path.resolve(__dirname, "..");
  for (const modulePath of [
    require.resolve("../feature-flags/runtime.cjs"),
    require.resolve("../feature-flags/provider.cjs"),
    require.resolve("../feature-flags/registry.json"),
  ]) {
    assert.equal(path.relative(packageRoot, modulePath).startsWith(".."), false);
  }

  assert.equal(featureFlagRegistry.length, 6);
  assert.equal(resolveBooleanFeatureFlag("lzyumi.owner-worker-refresh", {
    environment: { LZYUMI_OWNER_WORKER_REFRESH_ENABLED: " TRUE " },
    runtime: "report-engine",
  }), true);
  assert.equal(resolveBooleanFeatureFlag("china-stats.broker", {
    environment: { CHINA_STATS_BROKER_ENABLED: " yes " },
    runtime: "report-engine",
  }), true);
  assert.equal(resolveBooleanFeatureFlag("lzyumi.viewer-refresh", {
    environment: {},
    runtime: "report-engine",
  }), false);
});

test("report engine Railway provider preserves worker-specific local fallbacks", async () => {
  const provider = createFeatureFlagProvider({
    runtime: "report-engine",
    environment: {
      ECL_FEATURE_FLAG_PROVIDER: "railway",
      RAILWAY_TOKEN: "synthetic-project-token",
      LZYUMI_VIEWER_REFRESH_ENABLED: " TRUE ",
    },
    logger: { info() {}, warn() {} },
  });
  provider.setRailwayClient({
    async init() {},
    evaluateBoolean(_key, _context, fallback) {
      return { value: fallback, reason: "NOT_FOUND" };
    },
  });
  await provider.initialize();

  assert.deepEqual(provider.evaluateBoolean("lzyumi.viewer-refresh"), {
    key: "lzyumi.viewer-refresh",
    value: true,
    source: "environment",
    reason: "railway-not-found",
  });
});
