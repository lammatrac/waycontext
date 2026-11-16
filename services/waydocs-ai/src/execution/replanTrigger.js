/**
 * Q-004 re-plan trigger (§6.2.4/§6.2.5, this phase's item 2 -- "Phase 10
 * (Maintenance-mode / regeneration hardening) must build the actual
 * consumer that reacts to `stage: "changed"` and triggers a re-plan",
 * per contracts.md's Phase 6 section).
 *
 * Phase 6's `executor.js` already produces the *signal*: an unresolvable
 * step target mid-execution aborts the run and records `run.stage =
 * "changed"` + `run.changed = { stepIndex, action, target, reason }`
 * (Q-004, adopted in signal, not in literal "re-plan" verb -- Phase 6
 * does not itself re-plan, since REQ-004 keeps AI planning judgment out
 * of the deterministic execution layer). This module is the missing
 * consumer: it recognizes the signal and performs the mechanical
 * stage transition + audit trail needed for *something* (an operator via
 * the CLI today; a future Maintenance-mode scheduler later) to actually
 * act on it.
 *
 * It deliberately does NOT re-invoke Phase 4's `runOutlineStage` or any
 * AI planning pass itself -- deciding what to re-plan (new seeds? the
 * same outline, re-confirmed?) is an orchestration/product decision this
 * module has no information to make safely, and building that decision
 * logic is out of this phase's four assigned items. What it *does* do is
 * make "changed" an actionable, auditable state transition instead of an
 * inert run record: it moves `stage: "changed"` to `"planning"` -- the
 * exact same stage Phase 9's Q-006 rejection path already uses for "this
 * run needs to go back to the top of the pipeline" (contracts.md, Phase
 * 9) -- so every "start over" path in this system lands on one
 * consistent stage value, and appends a durable audit-trail entry
 * (`run.replanTriggers[]`, mirroring Phase 9's `run.approvals[]`
 * pattern) recording which "changed" signal caused the transition.
 */
import { getRun, updateRun } from "../orchestrator/runStore.js";

export class ReplanTriggerError extends Error {
  constructor(reason, details = {}) {
    super(reason);
    this.name = "ReplanTriggerError";
    this.details = { reason, ...details };
  }
}

/** The stage a re-plan trigger sends a run back to -- Phase 9's own
 *  `rejectedStage` value (`APPROVAL_GATES.*.rejectedStage`), so both
 *  "changed mid-execution" and "rejected at a review gate" land on the
 *  same re-entry point into the pipeline. */
export const REPLAN_TARGET_STAGE = "planning";

/** Whether `run` currently carries an actionable Q-004 "changed" signal. */
export function needsReplan(run) {
  return Boolean(run) && run.stage === "changed" && Boolean(run.changed);
}

/**
 * Moves a "changed" run back to `"planning"` (Q-004's re-plan trigger),
 * appending a `run.replanTriggers[]` entry recording the `changed`
 * payload that caused it, `reason`, and a timestamp. `updateRun` merges
 * additively, so the original `run.changed` record (and every other
 * pipeline artifact) is never discarded -- only `stage` moves and a new
 * audit entry is appended, mirroring Phase 9's rejection semantics.
 *
 * Throws `ReplanTriggerError("not_changed")` if the run isn't currently
 * carrying an actionable "changed" signal (see `needsReplan`), and
 * `ReplanTriggerError("run_not_found")` for an unknown run id.
 */
export async function triggerReplan(runId, options = {}) {
  const { runsDir, reason } = options;

  const run = getRun(runId, { runsDir });
  if (!run) {
    throw new ReplanTriggerError("run_not_found", { runId });
  }
  if (!needsReplan(run)) {
    throw new ReplanTriggerError("not_changed", { runId, currentStage: run.stage });
  }

  const replanTriggers = [
    ...(run.replanTriggers || []),
    {
      changed: run.changed,
      reason: reason || (run.changed && run.changed.reason) || "target_unresolved",
      at: new Date().toISOString(),
    },
  ];

  return updateRun(runId, { stage: REPLAN_TARGET_STAGE, replanTriggers }, { runsDir });
}
