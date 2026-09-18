import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { triggerRun, updateRun, getRun } from "../src/orchestrator/runStore.js";
import { needsReplan, triggerReplan, ReplanTriggerError } from "../src/execution/replanTrigger.js";

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("needsReplan is false for a run that never hit the changed signal", () => {
  const run = { stage: "executing" };
  assert.equal(needsReplan(run), false);
  assert.equal(needsReplan(null), false);
  assert.equal(needsReplan(undefined), false);
});

test("needsReplan is true only when stage is changed AND run.changed is present", () => {
  assert.equal(needsReplan({ stage: "changed" }), false); // no `changed` payload
  assert.equal(
    needsReplan({ stage: "changed", changed: { stepIndex: 1, action: "click", target: "X", reason: "target_unresolved" } }),
    true,
  );
});

test("triggerReplan moves a changed run back to planning and records the trigger", async () => {
  const runsDir = tempDir("waydocs-runs-");
  let run = triggerRun({ target: "Q-004 replan test" }, { runsDir });
  run = updateRun(
    run.id,
    {
      status: "failed",
      stage: "changed",
      changed: { stepIndex: 2, action: "click", target: "Old Button", reason: "target_unresolved" },
    },
    { runsDir },
  );

  const updated = await triggerReplan(run.id, { runsDir, reason: "target_unresolved" });

  assert.equal(updated.stage, "planning");
  assert.equal(updated.replanTriggers.length, 1);
  assert.deepEqual(updated.replanTriggers[0].changed, run.changed);
  assert.equal(updated.replanTriggers[0].reason, "target_unresolved");
  assert.equal(typeof updated.replanTriggers[0].at, "string");

  // Never discards the original `changed` record -- additive only.
  assert.deepEqual(updated.changed, run.changed);

  const persisted = getRun(run.id, { runsDir });
  assert.deepEqual(persisted, updated);
});

test("triggerReplan throws when the run is not in the changed stage", async () => {
  const runsDir = tempDir("waydocs-runs-");
  const run = triggerRun({ target: "Not changed" }, { runsDir });

  await assert.rejects(
    () => triggerReplan(run.id, { runsDir }),
    (err) => err instanceof ReplanTriggerError && err.details.reason === "not_changed",
  );
});

test("triggerReplan throws for an unknown run id", async () => {
  const runsDir = tempDir("waydocs-runs-");
  await assert.rejects(
    () => triggerReplan("does-not-exist", { runsDir }),
    (err) => err instanceof ReplanTriggerError && err.details.reason === "run_not_found",
  );
});
