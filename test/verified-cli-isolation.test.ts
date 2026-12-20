import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { allowsCompatibilityRead } from "../lib/verified-facts-policy";

test("direct diagnostics and ranked backfill check compatibility before loading clients", async t => {
  // Test the entry barrier alone. The commands themselves can make requests
  // or change data and must never be run as part of this fixture.
  for (const file of [
    "probe-lzyumi-champ.mjs", "probe-lzyumi-filter.mjs", "test-live-match.ts",
    "test-lzyumi.ts", "test-lzyumi-full-flow.ts", "backfill-ranked-games.ts",
  ]) {
    const source = await readFile(new URL("../scripts/" + file, import.meta.url), "utf8");
    assert.ok(source.startsWith('import "./require-compatibility.cjs";'), file);
  }
  const prior = process.env.ECL_FACTS_COMPATIBILITY;
  t.after(() => {
    if (prior === undefined) delete process.env.ECL_FACTS_COMPATIBILITY;
    else process.env.ECL_FACTS_COMPATIBILITY = prior;
  });
  for (const mode of [undefined, "", "legacy", "isolated", "unrecognized"]) {
    if (mode === undefined) delete process.env.ECL_FACTS_COMPATIBILITY;
    else process.env.ECL_FACTS_COMPATIBILITY = mode;
    const run = spawnSync(process.execPath, ["scripts/require-compatibility.cjs"], {
      env: { NODE_ENV: "test", ECL_FACTS_COMPATIBILITY: mode },
      encoding: "utf8", windowsHide: true, timeout: 5000,
    });
    const allowed = mode === undefined || mode === "" || mode === "legacy";
    assert.equal(allowsCompatibilityRead(), allowed);
    assert.equal(run.status, allowed ? 0 : 1);
    assert.equal(run.stdout, "");
    assert.equal(run.stderr.trim(), allowed ? "" : "This command is unavailable in the selected compatibility mode.");
  }
});
