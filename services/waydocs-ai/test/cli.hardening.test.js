import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { updateRun } from "../src/orchestrator/runStore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "src", "cli.js");

function runCli(args, runsDir, extraEnv = {}) {
  return execFileSync("node", [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, WAYDOCS_AI_RUNS_DIR: runsDir, ...extraEnv },
  });
}

function tmpRunsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "waydocs-ai-cli-hardening-test-"));
}

test("`reset-fixtures` marks a run's fixtures reset via the configured reset command (Q-008)", () => {
  const runsDir = tmpRunsDir();
  const created = JSON.parse(runCli(["run", "Reset test"], runsDir));

  const out = runCli(["reset-fixtures", created.id], runsDir, { WAYDOCS_AI_FIXTURE_RESET_CMD: "true" });
  const run = JSON.parse(out);

  assert.equal(run.fixturesReset, true);
  assert.ok(run.fixturesResetAt);
});

test("`reset-fixtures` exits non-zero and leaves fixturesReset false when the reset command fails", () => {
  const runsDir = tmpRunsDir();
  const created = JSON.parse(runCli(["run", "Reset failure test"], runsDir));

  assert.throws(() => runCli(["reset-fixtures", created.id], runsDir, { WAYDOCS_AI_FIXTURE_RESET_CMD: "false" }));

  const status = JSON.parse(runCli(["status", created.id], runsDir));
  assert.notEqual(status.fixturesReset, true);
  assert.equal(status.failureReason, "fixture_reset_failed");
});

test("`replan` moves a changed run back to planning (Q-004)", () => {
  const runsDir = tmpRunsDir();
  const created = JSON.parse(runCli(["run", "Replan test"], runsDir));
  updateRun(
    created.id,
    { stage: "changed", changed: { stepIndex: 0, action: "click", target: "X", reason: "target_unresolved" } },
    { runsDir },
  );

  const out = runCli(["replan", created.id], runsDir);
  const run = JSON.parse(out);

  assert.equal(run.stage, "planning");
  assert.equal(run.replanTriggers.length, 1);
});

test("`replan` exits non-zero for a run that is not in the changed stage", () => {
  const runsDir = tmpRunsDir();
  const created = JSON.parse(runCli(["run", "Not changed"], runsDir));

  assert.throws(() => runCli(["replan", created.id], runsDir));
});
