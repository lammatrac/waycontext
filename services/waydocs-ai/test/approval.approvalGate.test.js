import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { triggerRun, updateRun, getRun } from "../src/orchestrator/runStore.js";
import {
  ApprovalError,
  APPROVAL_GATES,
  requestApproval,
  approveRun,
  rejectRun,
  assertOutlineApproved,
  assertPublishApproved,
  assertPlanApproved,
} from "../src/approval/approvalGate.js";
import { validateTutorialPlan } from "../src/tutorial/schema.js";
import { hashPlan } from "../src/tutorial/planHash.js";

function tmpRunsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "waydocs-ai-approval-test-"));
}

test("requestApproval moves an outline-ready run into the outline gate's awaiting stage", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });
  updateRun(created.id, { stage: "outline" }, { runsDir });

  const updated = requestApproval(created.id, "outline", { runsDir });

  assert.equal(updated.stage, APPROVAL_GATES.outline.awaitingStage);
  assert.equal(updated.stage, "awaiting_outline_approval");
});

test("requestApproval throws ApprovalError when the run isn't in a ready stage for that gate", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });
  // stage is still null -- not "outline" -- so the outline gate isn't ready to open.

  assert.throws(
    () => requestApproval(created.id, "outline", { runsDir }),
    (err) => err instanceof ApprovalError && err.details.reason === "not_ready_for_approval",
  );
});

test("requestApproval throws ApprovalError for an unknown gate name", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });
  updateRun(created.id, { stage: "outline" }, { runsDir });

  assert.throws(
    () => requestApproval(created.id, "not-a-real-gate", { runsDir }),
    (err) => err instanceof ApprovalError && err.details.reason === "unknown_gate",
  );
});

test("requestApproval is idempotent when the run is already awaiting that gate's approval", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });
  updateRun(created.id, { stage: "outline" }, { runsDir });
  requestApproval(created.id, "outline", { runsDir });

  const again = requestApproval(created.id, "outline", { runsDir });

  assert.equal(again.stage, "awaiting_outline_approval");
  assert.equal(getRun(created.id, { runsDir }).stage, "awaiting_outline_approval");
});

test("approveRun moves an awaiting outline-gate run to stage \"approved\" (outline sign-off only; execution still needs the plan gate)", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });
  updateRun(created.id, { stage: "outline" }, { runsDir });
  requestApproval(created.id, "outline", { runsDir });

  const approved = approveRun(created.id, "outline", { runsDir, approvedBy: "trac" });

  assert.equal(approved.stage, "approved");
  assert.equal(approved.stage, APPROVAL_GATES.outline.approvedStage);
  assert.equal(approved.approvals.length, 1);
  assert.deepEqual(approved.approvals[0].gate, "outline");
  assert.deepEqual(approved.approvals[0].decision, "approved");
  assert.equal(approved.approvals[0].by, "trac");
  assert.ok(approved.approvals[0].at);
});

test("approveRun moves an awaiting publish-gate run to stage \"published\"", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });
  updateRun(created.id, { stage: "assembled" }, { runsDir });
  requestApproval(created.id, "publish", { runsDir });

  const approved = approveRun(created.id, "publish", { runsDir });

  assert.equal(approved.stage, "published");
});

test("approveRun throws ApprovalError when the run isn't awaiting that gate's approval", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });
  updateRun(created.id, { stage: "outline" }, { runsDir });
  // never requested approval -- still "outline", not "awaiting_outline_approval"

  assert.throws(
    () => approveRun(created.id, "outline", { runsDir }),
    (err) => err instanceof ApprovalError && err.details.reason === "not_awaiting_approval",
  );
});

test("rejectRun moves an awaiting outline-gate run back to \"planning\" (Q-006)", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });
  updateRun(created.id, { stage: "outline", outline: { sections: [] } }, { runsDir });
  requestApproval(created.id, "outline", { runsDir });

  const rejected = rejectRun(created.id, "outline", { runsDir, rejectedBy: "trac", reason: "missing workflow" });

  assert.equal(rejected.stage, "planning");
  assert.equal(rejected.approvals[0].decision, "rejected");
  assert.equal(rejected.approvals[0].reason, "missing workflow");
  // Q-006: rejection never discards prior pipeline artifacts.
  assert.deepEqual(rejected.outline, { sections: [] });
});

test("rejectRun moves an awaiting publish-gate run back to \"planning\" (Q-006) without discarding the assembled artifact", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });
  updateRun(created.id, { stage: "assembled", assembly: { outputPath: "/tmp/final.mp4" } }, { runsDir });
  requestApproval(created.id, "publish", { runsDir });

  const rejected = rejectRun(created.id, "publish", { runsDir });

  assert.equal(rejected.stage, "planning");
  assert.deepEqual(rejected.assembly, { outputPath: "/tmp/final.mp4" });
});

test("rejectRun throws ApprovalError when the run isn't awaiting that gate's approval", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });

  assert.throws(
    () => rejectRun(created.id, "publish", { runsDir }),
    (err) => err instanceof ApprovalError && err.details.reason === "not_awaiting_approval",
  );
});

// --- AC-008 / Phase 6 precondition assertions -------------------------------

test("assertOutlineApproved does not throw once the outline gate has approved the run", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });
  updateRun(created.id, { stage: "outline" }, { runsDir });
  requestApproval(created.id, "outline", { runsDir });
  const approved = approveRun(created.id, "outline", { runsDir });

  assert.doesNotThrow(() => assertOutlineApproved(approved));
});

test("assertOutlineApproved throws ApprovalError for a run that hasn't cleared the outline gate", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });
  updateRun(created.id, { stage: "outline" }, { runsDir });

  assert.throws(
    () => assertOutlineApproved(getRun(created.id, { runsDir })),
    (err) => err instanceof ApprovalError && err.details.reason === "outline_not_approved",
  );
});

test("assertPublishApproved does not throw once the publish gate has approved the run (AC-008)", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });
  updateRun(created.id, { stage: "assembled" }, { runsDir });
  requestApproval(created.id, "publish", { runsDir });
  const approved = approveRun(created.id, "publish", { runsDir });

  assert.doesNotThrow(() => assertPublishApproved(approved));
});

test("assertPublishApproved throws ApprovalError for a completed, assembled video with no human approval (AC-008)", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });
  const assembled = updateRun(created.id, { stage: "assembled", assembly: { outputPath: "/tmp/x.mp4" } }, { runsDir });

  assert.throws(
    () => assertPublishApproved(assembled),
    (err) => err instanceof ApprovalError && err.details.reason === "publish_not_approved",
  );
});

// --- Plan-approval gate bound to plan content ------------------------------

const samplePlan = () => ({
  title: "t",
  language: "en",
  schemaVersion: 1,
  steps: [{ action: "goto", url: "http://127.0.0.1/a" }],
});

function runAtPlanned(runsDir, plan = samplePlan()) {
  const created = triggerRun({ target: "Plan gate" }, { runsDir });
  updateRun(created.id, { stage: "outline" }, { runsDir });
  requestApproval(created.id, "outline", { runsDir });
  approveRun(created.id, "outline", { runsDir });
  updateRun(created.id, { plan, planHash: hashPlan(plan), stage: "planned" }, { runsDir });
  return created.id;
}

test("plan gate: requestApproval requires stage \"planned\"", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Plan gate" }, { runsDir });
  updateRun(created.id, { stage: "outline" }, { runsDir });
  assert.throws(
    () => requestApproval(created.id, "plan", { runsDir }),
    (err) => err instanceof ApprovalError && err.details.reason === "not_ready_for_approval",
  );
  updateRun(created.id, { stage: "planned" }, { runsDir });
  assert.equal(requestApproval(created.id, "plan", { runsDir }).stage, "awaiting_plan_approval");
});

test("approveRun plan records planHash", () => {
  const runsDir = tmpRunsDir();
  const id = runAtPlanned(runsDir);
  requestApproval(id, "plan", { runsDir });
  const run = approveRun(id, "plan", { runsDir });
  assert.equal(run.stage, "plan_approved");
  assert.equal(run.approvals.at(-1).planHash, run.planHash);
});

test("assertPlanApproved passes for the approved plan and assertOutlineApproved still passes at plan_approved", () => {
  const runsDir = tmpRunsDir();
  const plan = samplePlan();
  const id = runAtPlanned(runsDir, plan);
  requestApproval(id, "plan", { runsDir });
  const run = approveRun(id, "plan", { runsDir });
  assert.doesNotThrow(() => assertPlanApproved(run, plan));
  assert.doesNotThrow(() => assertOutlineApproved(run));
});

test("assertPlanApproved rejects a modified plan", () => {
  const runsDir = tmpRunsDir();
  const plan = samplePlan();
  const id = runAtPlanned(runsDir, plan);
  requestApproval(id, "plan", { runsDir });
  const run = approveRun(id, "plan", { runsDir });
  plan.steps[0].url = "http://127.0.0.1/other";
  assert.throws(
    () => assertPlanApproved(run, plan),
    (err) => err instanceof ApprovalError && err.details.reason === "plan_hash_mismatch",
  );
});

test("assertPlanApproved rejects a run that only cleared the outline gate", () => {
  const runsDir = tmpRunsDir();
  const id = runAtPlanned(runsDir);
  assert.throws(
    () => assertPlanApproved(getRun(id, { runsDir }), samplePlan()),
    (err) => err instanceof ApprovalError && err.details.reason === "plan_not_approved",
  );
});

test("hashPlan is key-order independent", () => {
  assert.equal(hashPlan({ a: 1, b: 2 }), hashPlan({ b: 2, a: 1 }));
  assert.equal(hashPlan({ x: { a: 1, b: [{ c: 1, d: 2 }] } }), hashPlan({ x: { b: [{ d: 2, c: 1 }], a: 1 } }));
  assert.notEqual(hashPlan({ a: 1 }), hashPlan({ a: 2 }));
});

test("approveRun plan refuses when run.plan is missing", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "No plan" }, { runsDir });
  updateRun(created.id, { stage: "planned" }, { runsDir });
  requestApproval(created.id, "plan", { runsDir });
  assert.throws(
    () => approveRun(created.id, "plan", { runsDir }),
    (err) => err instanceof ApprovalError && err.details.reason === "plan_missing",
  );
  const after = getRun(created.id, { runsDir });
  assert.equal(after.stage, "awaiting_plan_approval");
  assert.equal((after.approvals || []).length, 0);
});

test("approveRun plan refuses when stored planHash disagrees with run.plan", () => {
  const runsDir = tmpRunsDir();
  const id = runAtPlanned(runsDir);
  updateRun(id, { planHash: "0".repeat(64) }, { runsDir });
  requestApproval(id, "plan", { runsDir });
  const before = getRun(id, { runsDir }).approvals.length;
  assert.throws(
    () => approveRun(id, "plan", { runsDir }),
    (err) => err instanceof ApprovalError && err.details.reason === "plan_hash_mismatch",
  );
  const after = getRun(id, { runsDir });
  assert.equal(after.stage, "awaiting_plan_approval");
  assert.equal(after.approvals.length, before);
});

test("approveRun plan surfaces an invalid plan as invalid_plan", () => {
  const runsDir = tmpRunsDir();
  const id = runAtPlanned(runsDir);
  updateRun(id, { plan: { title: "", steps: [] } }, { runsDir });
  requestApproval(id, "plan", { runsDir });
  assert.throws(
    () => approveRun(id, "plan", { runsDir }),
    (err) => err instanceof ApprovalError && err.details.reason === "invalid_plan",
  );
  assert.equal(getRun(id, { runsDir }).stage, "awaiting_plan_approval");
});

test("approveRun plan records the computed hash", () => {
  const runsDir = tmpRunsDir();
  const plan = samplePlan();
  const id = runAtPlanned(runsDir, plan);
  updateRun(id, { planHash: undefined }, { runsDir });
  requestApproval(id, "plan", { runsDir });
  const run = approveRun(id, "plan", { runsDir });
  assert.equal(run.approvals.at(-1).planHash, hashPlan(validateTutorialPlan(plan)));
});
