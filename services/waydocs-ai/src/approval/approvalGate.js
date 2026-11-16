/**
 * Q-006 approval-gate primitive (REQ-016, AC-008, §6.2.1).
 *
 * One reusable gate, applied at two pipeline points via Phase 2's run-store
 * `stage` transitions, instead of two bespoke implementations:
 *
 *   - `APPROVAL_GATES.outline` -- Q-002's outline-approval gate: human
 *     sign-off on Phase 4's generated outline (`run.stage === "outline"`)
 *     before a full plan is built. It does NOT authorize execution; that
 *     requires the separate plan gate below.
 *
 *   - `APPROVAL_GATES.plan` -- sign-off on the concrete tutorial plan
 *     (`run.stage === "planned"`), bound to a SHA-256 of the plan computed
 *     from the stored `run.plan` at approval time. The executor always
 *     calls `assertPlanApproved`, which re-hashes the plan it is about to
 *     run, so an edited plan is refused.
 *
 *   - `APPROVAL_GATES.publish` -- REQ-016/AC-008's publish gate: human
 *     approval of Phase 8's assembled video (`run.stage === "assembled"`)
 *     before the run is considered published.
 *
 * Q-006 (mandatory/non-bypassable in v1; approve/reject only, no
 * partial/edit-in-place, no single-step re-run; a rejected run returns to
 * planning) is honored by construction: this module exposes no edit/partial
 * approval function, only whole-run `approveRun`/`rejectRun`, and both
 * gates' `rejectedStage` is `"planning"` -- matching Q-006's resolution text
 * verbatim. `updateRun` never deletes fields, so a rejection never discards
 * `run.outline`/`run.narration`/`run.assembly`/etc. -- only `stage` moves.
 */
import { getRun, updateRun } from "../orchestrator/runStore.js";
import { hashPlan } from "../tutorial/planHash.js";
import { validateTutorialPlan } from "../tutorial/schema.js";

export class ApprovalError extends Error {
  constructor(reason, details = {}) {
    super(reason);
    this.name = "ApprovalError";
    this.details = { reason, ...details };
  }
}

export const APPROVAL_GATES = Object.freeze({
  outline: Object.freeze({
    name: "outline",
    readyStages: Object.freeze(["outline"]),
    awaitingStage: "awaiting_outline_approval",
    approvedStage: "approved",
    rejectedStage: "planning",
  }),
  plan: Object.freeze({
    name: "plan",
    readyStages: Object.freeze(["planned"]),
    awaitingStage: "awaiting_plan_approval",
    approvedStage: "plan_approved",
    rejectedStage: "planning",
  }),
  publish: Object.freeze({
    name: "publish",
    readyStages: Object.freeze(["assembled"]),
    awaitingStage: "awaiting_approval",
    approvedStage: "published",
    rejectedStage: "planning",
  }),
});

function resolveGate(gateName) {
  const gate = APPROVAL_GATES[gateName];
  if (!gate) {
    throw new ApprovalError("unknown_gate", { gateName, known: Object.keys(APPROVAL_GATES) });
  }
  return gate;
}

function loadRun(runId, options) {
  const run = getRun(runId, options);
  if (!run) {
    throw new ApprovalError("run_not_found", { runId });
  }
  return run;
}

/**
 * Opens `gateName`'s approval gate on `runId`: moves the run from that
 * gate's `readyStages` into its `awaitingStage`. Idempotent if the run is
 * already awaiting that gate's approval.
 */
export function requestApproval(runId, gateName, options = {}) {
  const gate = resolveGate(gateName);
  const run = loadRun(runId, options);

  if (run.stage === gate.awaitingStage) return run;

  if (!gate.readyStages.includes(run.stage)) {
    throw new ApprovalError("not_ready_for_approval", {
      runId,
      gate: gate.name,
      currentStage: run.stage,
      expectedStages: gate.readyStages,
    });
  }

  return updateRun(runId, { stage: gate.awaitingStage }, options);
}

function assertAwaiting(run, gate, runId) {
  if (run.stage !== gate.awaitingStage) {
    throw new ApprovalError("not_awaiting_approval", {
      runId,
      gate: gate.name,
      currentStage: run.stage,
      expectedStage: gate.awaitingStage,
    });
  }
}

/**
 * Approves `runId` at `gateName`'s gate: `awaitingStage` -> `approvedStage`.
 * Throws unless the run is currently awaiting that gate's approval (Q-006:
 * no partial/edit-in-place approval -- the run must have been opened for
 * review via `requestApproval` first).
 */
export function approveRun(runId, gateName, options = {}) {
  const gate = resolveGate(gateName);
  const run = loadRun(runId, options);
  assertAwaiting(run, gate, runId);

  // The plan gate binds the sign-off to the plan actually stored on the run:
  // the hash is computed here (same normalization as the executor), never
  // trusted from `run.planHash`.
  let planHash;
  if (gate.name === "plan") {
    if (!run.plan) throw new ApprovalError("plan_missing", { runId });
    try {
      planHash = hashPlan(validateTutorialPlan(run.plan));
    } catch (err) {
      throw new ApprovalError("invalid_plan", { runId, message: err.message });
    }
    if (run.planHash && run.planHash !== planHash) {
      throw new ApprovalError("plan_hash_mismatch", {
        runId,
        storedPlanHash: run.planHash,
        computedPlanHash: planHash,
      });
    }
  }

  const approvals = [
    ...(run.approvals || []),
    {
      gate: gate.name,
      decision: "approved",
      by: options.approvedBy || null,
      at: new Date().toISOString(),
      ...(gate.name === "plan" ? { planHash } : {}),
    },
  ];

  return updateRun(runId, { stage: gate.approvedStage, approvals }, options);
}

/**
 * Rejects `runId` at `gateName`'s gate: `awaitingStage` -> `rejectedStage`
 * (Q-006: always `"planning"`). `updateRun` merges additively, so no prior
 * pipeline artifact (`run.outline`/`run.narration`/`run.assembly`/etc.) is
 * ever discarded by a rejection -- only `stage` (and the new `approvals`
 * entry) change.
 */
export function rejectRun(runId, gateName, options = {}) {
  const gate = resolveGate(gateName);
  const run = loadRun(runId, options);
  assertAwaiting(run, gate, runId);

  const approvals = [
    ...(run.approvals || []),
    {
      gate: gate.name,
      decision: "rejected",
      by: options.rejectedBy || null,
      reason: options.reason || null,
      at: new Date().toISOString(),
    },
  ];

  return updateRun(runId, { stage: gate.rejectedStage, approvals }, options);
}

// --- Precondition assertions (AC-008's actual enforcement point) -----------
//
// Mirrors Phase 3's `guardrails.js` pattern: pure precondition functions.
// `executeTutorialPlan` calls `assertOutlineApproved` and
// `assertPlanApproved` before launching a browser; `assertPublishApproved`
// is for whatever eventual publish action gets built.

function latestApproval(run, gateName) {
  const entries = ((run && run.approvals) || []).filter((a) => a.gate === gateName);
  return entries.length ? entries[entries.length - 1] : null;
}

/**
 * Throws ApprovalError unless the latest `outline` entry in `run.approvals`
 * is `approved`. Checks the approval history, not the current stage, so it
 * still passes once the run has moved on (e.g. `plan_approved`).
 */
export function assertOutlineApproved(run) {
  const latest = latestApproval(run, APPROVAL_GATES.outline.name);
  if (!latest || latest.decision !== "approved") {
    throw new ApprovalError("outline_not_approved", {
      runId: run && run.id,
      currentStage: run && run.stage,
    });
  }
}

/**
 * Throws ApprovalError unless `run` is at `plan_approved` with an approved
 * latest `plan` approval (`plan_not_approved`), and `plan` hashes to the
 * `planHash` recorded in that approval (`plan_hash_mismatch`): a plan edited
 * after sign-off is not the plan a human approved.
 */
export function assertPlanApproved(run, plan) {
  const latest = latestApproval(run, APPROVAL_GATES.plan.name);
  if (!run || run.stage !== APPROVAL_GATES.plan.approvedStage || !latest || latest.decision !== "approved") {
    throw new ApprovalError("plan_not_approved", {
      runId: run && run.id,
      currentStage: run && run.stage,
    });
  }
  const actual = hashPlan(plan);
  if (!latest.planHash || actual !== latest.planHash) {
    throw new ApprovalError("plan_hash_mismatch", {
      runId: run.id,
      approvedPlanHash: latest.planHash || null,
      actualPlanHash: actual,
    });
  }
}

/**
 * Throws ApprovalError unless `run` has cleared the publish-approval gate
 * (`run.stage === "published"`) -- AC-008's literal statement ("given a
 * completed, assembled tutorial video, when no human has approved it, then
 * it is not published") as a checkable precondition. Intended for whatever
 * eventual "publish" action (upload/deploy the final video) gets built.
 */
export function assertPublishApproved(run) {
  if (!run || run.stage !== APPROVAL_GATES.publish.approvedStage) {
    throw new ApprovalError("publish_not_approved", {
      runId: run && run.id,
      currentStage: run && run.stage,
    });
  }
}
