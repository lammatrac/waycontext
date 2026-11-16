/**
 * Planning stage: approved outline -> validated tutorial plan on the run,
 * mirroring `runOutlineStage` / `runNarrationStage`. Stores the validated
 * (zod-normalized) plan and `planHash = hashPlan(<that same plan>)`, which is
 * what the plan-approval gate and executor hash against.
 */
import { assertOutlineApproved, ApprovalError } from "../approval/approvalGate.js";
import { buildFailurePatch } from "../observability/failureTaxonomy.js";
import { getRun, updateRun } from "../orchestrator/runStore.js";
import { hashPlan } from "../tutorial/planHash.js";
import { planFromOutline, PlanningError } from "./planner.js";

export async function runPlanningStage(
  runId,
  { provider, language, stagingBaseUrl, credentialRefs, allowlist, runsDir, maxAttempts } = {},
) {
  const run = getRun(runId, { runsDir });
  if (!run) throw new Error(`runPlanningStage: no such run "${runId}"`);

  try {
    try {
      assertOutlineApproved(run);
    } catch (err) {
      if (err instanceof ApprovalError) {
        throw new PlanningError("outline_not_approved", { runId, currentStage: run.stage });
      }
      throw err;
    }

    const plan = await planFromOutline(run.outline, {
      provider,
      language,
      stagingBaseUrl,
      credentialRefs,
      allowlist,
      ...(maxAttempts === undefined ? {} : { maxAttempts }),
    });

    return updateRun(runId, { stage: "planned", plan, planHash: hashPlan(plan) }, { runsDir });
  } catch (err) {
    try {
      updateRun(
        runId,
        { status: "failed", stage: "blocked", failureReason: "planning_failed", ...buildFailurePatch(err) },
        { runsDir },
      );
    } catch {
      // Recording the failure is best-effort; the planning error is what the caller needs.
    }
    throw err;
  }
}
