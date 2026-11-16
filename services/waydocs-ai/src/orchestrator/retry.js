/**
 * Operator retry for a failed or interrupted run (controller ruling R18).
 *
 * `advanceRun` records `failedAtStage` on every failure. `retryRun` maps that
 * stage (or, for a run left at an in-flight stage after a crash, the in-flight
 * stage itself) to the stage `advanceRun` should re-enter, and moves the run
 * there. It never crosses a human gate the run has not cleared: re-entry past
 * the outline or plan gate requires that gate's latest decision to be
 * `approved`, otherwise the run falls back to `planning` (the same stage a
 * rejection returns to). A `changed` run is refused: it needs a re-plan
 * (`replan`), not a retry. Every retry is appended to `run.retries`.
 */
import { APPROVAL_GATES } from "../approval/approvalGate.js";
import { getRun, updateRun } from "./runStore.js";

export class RetryError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "RetryError";
    this.details = details;
  }
}

// Stages a run can be left at mid-stage (e.g. after a crash); retried as if
// they had failed there.
const IN_FLIGHT_STAGES = new Set(["executing"]);

// failedAtStage -> re-entry stage. null/undefined are handled separately.
const REENTRY_BY_FAILED_STAGE = Object.freeze({
  planning: "planning",
  outline: "planning",
  approved: "approved",
  plan_approved: "plan_approved",
  executing: "plan_approved",
  executed: "executed",
  narrated: "narrated",
});

// The gate whose latest decision must be `approved` to re-enter each stage.
// "executed"/"narrated" sit past the plan gate too, so they are checked
// against it as well (fail closed).
const REQUIRED_GATE_BY_REENTRY = Object.freeze({
  approved: APPROVAL_GATES.outline.name,
  plan_approved: APPROVAL_GATES.plan.name,
  executed: APPROVAL_GATES.plan.name,
  narrated: APPROVAL_GATES.plan.name,
});

function latestDecision(run, gateName) {
  const entries = (run.approvals || []).filter((a) => a.gate === gateName);
  return entries.length ? entries[entries.length - 1].decision : null;
}

/**
 * Moves a failed (`blocked` stage or `failed` status) or interrupted run back
 * to a resumable stage with status `pending`. Throws RetryError (and writes
 * nothing) when the run is not retryable. Returns the updated run.
 */
export function retryRun(runId, { runsDir } = {}) {
  const opts = { runsDir };
  const run = getRun(runId, opts);
  if (!run) throw new RetryError(`retry: no such run "${runId}"`, { runId });

  const stage = run.stage ?? null;
  if (stage === "changed") {
    throw new RetryError(
      `retry: run ${runId} is "changed" (the UI no longer matches the plan); use \`replan ${runId}\` instead`,
      { runId, stage },
    );
  }

  const inFlight = IN_FLIGHT_STAGES.has(stage);
  if (!inFlight && stage !== "blocked" && run.status !== "failed") {
    throw new RetryError(
      `retry: run ${runId} at stage "${stage}" cannot be retried (only failed, blocked or interrupted runs can)`,
      { runId, stage },
    );
  }

  const failedAtStage = inFlight ? stage : (run.failedAtStage ?? null);
  let toStage = failedAtStage === null ? "planning" : REENTRY_BY_FAILED_STAGE[failedAtStage];
  if (!toStage) {
    throw new RetryError(
      `retry: run ${runId} failed at an unknown stage "${failedAtStage}"; no safe re-entry point`,
      { runId, failedAtStage },
    );
  }

  const requiredGate = REQUIRED_GATE_BY_REENTRY[toStage];
  if (requiredGate && latestDecision(run, requiredGate) !== "approved") toStage = "planning";

  const retries = [...(run.retries || []), { fromStage: stage, toStage, at: new Date().toISOString() }];
  return updateRun(runId, { stage: toStage, status: "pending", failureReason: null, retries }, opts);
}
