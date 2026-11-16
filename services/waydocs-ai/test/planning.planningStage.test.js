import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { triggerRun, updateRun, getRun } from "../src/orchestrator/runStore.js";
import { requestApproval, approveRun } from "../src/approval/approvalGate.js";
import { classifyError } from "../src/observability/failureTaxonomy.js";
import { hashPlan } from "../src/tutorial/planHash.js";
import { createFakePlanProvider, PlanningError } from "../src/planning/planner.js";
import { runPlanningStage } from "../src/planning/planningStage.js";

const STAGING = "https://staging.example.com";

const outline = {
  sections: [{ title: "Getting Started", workflows: [{ title: "Login", sourceText: "Sign in", route: "/login" }] }],
  misses: [],
};

const plan = {
  title: "Getting Started",
  language: "en",
  steps: [
    { action: "goto", url: `${STAGING}/login`, narration: "Open the login page." },
    { action: "click", target: "Sign in", narration: "Sign in." },
  ],
};

function setup({ approveOutline = true } = {}) {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), "waydocs-ai-planning-test-"));
  const run = triggerRun({ target: "Getting Started" }, { runsDir });
  updateRun(run.id, { stage: "outline", outline }, { runsDir });
  if (approveOutline) {
    requestApproval(run.id, "outline", { runsDir });
    approveRun(run.id, "outline", { runsDir, approvedBy: "trac" });
  }
  return { runsDir, runId: run.id };
}

function options(provider, runsDir) {
  return {
    provider,
    language: "vi",
    stagingBaseUrl: STAGING,
    credentialRefs: [],
    allowlist: ["staging.example.com"],
    runsDir,
  };
}

test("runPlanningStage stores plan and planHash", async () => {
  const { runsDir, runId } = setup();
  const provider = createFakePlanProvider([plan]);

  const updated = await runPlanningStage(runId, options(provider, runsDir));

  assert.equal(updated.stage, "planned");
  assert.equal(updated.plan.schemaVersion, 1, "stores the validated (default-filled) plan");
  assert.equal(updated.plan.language, "vi");
  assert.equal(updated.planHash, hashPlan(updated.plan));

  const persisted = getRun(runId, { runsDir });
  assert.equal(persisted.planHash, hashPlan(persisted.plan));
  assert.match(provider.calls[0].prompt, /Sign in/);
});

test("runPlanningStage blocks on failure", async () => {
  const { runsDir, runId } = setup();
  const provider = createFakePlanProvider([{ refusal: "x" }]);

  await assert.rejects(runPlanningStage(runId, options(provider, runsDir)), (err) => {
    assert.ok(err instanceof PlanningError);
    assert.equal(err.reason, "refused");
    return true;
  });

  const persisted = getRun(runId, { runsDir });
  assert.equal(persisted.status, "failed");
  assert.equal(persisted.stage, "blocked");
  assert.equal(persisted.failureReason, "planning_failed");
  assert.equal(persisted.lastFailure.class, "PlanningError");
  assert.equal(classifyError(new PlanningError("refused")).known, true);
  assert.equal(persisted.lastFailure.reason, "refused");
  assert.equal(persisted.plan, undefined);
});

test("runPlanningStage requires an approved outline", async () => {
  const { runsDir, runId } = setup({ approveOutline: false });
  const provider = createFakePlanProvider([plan]);

  await assert.rejects(runPlanningStage(runId, options(provider, runsDir)), (err) => {
    assert.ok(err instanceof PlanningError);
    assert.equal(err.reason, "outline_not_approved");
    return true;
  });
  assert.equal(provider.calls.length, 0, "no LLM call before outline approval");

  const persisted = getRun(runId, { runsDir });
  assert.equal(persisted.stage, "blocked");
  assert.equal(persisted.failureReason, "planning_failed");
  assert.equal(persisted.lastFailure.reason, "outline_not_approved");
});

test("runPlanningStage rethrows the original planning error even if recording the failure fails", async () => {
  const { runsDir, runId } = setup();
  const provider = {
    calls: [],
    async proposePlan() {
      // Make the run file unwritable-as-JSON so updateRun throws in the catch.
      fs.writeFileSync(path.join(runsDir, `${runId}.json`), "{ not json");
      return { refusal: "x" };
    },
  };
  await assert.rejects(runPlanningStage(runId, options(provider, runsDir)), (err) => {
    assert.ok(err instanceof PlanningError);
    assert.equal(err.reason, "refused");
    return true;
  });
});
