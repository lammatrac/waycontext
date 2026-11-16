/**
 * Resumable pipeline driver: a deterministic state machine over `run.stage`
 * that runs the stage modules in order and stops at every human gate
 * (outline, plan, publish). Each call re-reads the run from the store, so a
 * later process can pick up where an earlier one stopped. No LLM logic lives
 * here (REQ-004): the only AI call is inside the planning stage it invokes.
 *
 * `advanceRun` loops until the run reaches a gate (`waitingOn`), a terminal
 * stage (`done`) or a failure (`blocked`). A stage failure that has been
 * recorded on the run is returned as `{ run, blocked: <failureReason> }`, and
 * a run left at an in-flight or unknown stage returns `blocked: "interrupted"`
 * without any write. Only unexpected errors (unknown run, usage errors)
 * throw. Every recorded failure also stores `failedAtStage`, the stage being
 * run when it failed, so `retryRun` (retry.js) knows where to re-enter.
 */
import { APPROVAL_GATES, requestApproval } from "../approval/approvalGate.js";
import { runAssemblyStage } from "../assembly/assemblyStage.js";
import { executeTutorialPlan } from "../execution/executor.js";
import { runNarrationStage } from "../narration/narrationStage.js";
import { buildFailurePatch } from "../observability/failureTaxonomy.js";
import { runOutlineStage } from "../outline/outlineGenerator.js";
import { runPlanningStage } from "../planning/planningStage.js";
import { resetFixtures } from "../safety/fixtureReset.js";
import { getRun, updateRun } from "./runStore.js";

const WAITING_BY_STAGE = Object.freeze(
  Object.fromEntries(Object.values(APPROVAL_GATES).map((gate) => [gate.awaitingStage, gate.name])),
);

// Stages a stage module may leave behind when it records its own failure.
const FAILURE_STAGES = new Set(["blocked", "changed", "failed"]);

function loadRun(runId, opts) {
  const run = getRun(runId, opts);
  if (!run) throw new Error(`advanceRun: no such run "${runId}"`);
  return run;
}

// `failedAtStage` is the stage advanceRun was running when it failed; `retry`
// uses it to pick where to re-enter (R18). The stage before outline is null,
// recorded as "planning".
function failedAt(stage) {
  return stage ?? "planning";
}

function block(runId, stage, failureReason, err, opts) {
  return updateRun(
    runId,
    {
      status: "failed",
      stage: "blocked",
      failureReason,
      failedAtStage: failedAt(stage),
      ...(err ? buildFailurePatch(err) : {}),
    },
    opts,
  );
}

/**
 * Runs one stage (`stage` is the run stage being processed). If it throws,
 * re-reads the run: a failure the stage already recorded is kept as is, with
 * `failedAtStage` added; otherwise the run is blocked with `failureReason`.
 * Returns `{ failed: run }` on failure, `{}` on success. Errors that leave no
 * run to record on (e.g. the run vanished) are rethrown.
 */
async function runStage(runId, stage, failureReason, opts, fn) {
  try {
    await fn();
    return {};
  } catch (err) {
    const run = getRun(runId, opts);
    if (!run) throw err;
    if (FAILURE_STAGES.has(run.stage)) {
      return { failed: updateRun(runId, { failedAtStage: failedAt(stage) }, opts) };
    }
    return { failed: block(runId, stage, failureReason, err, opts) };
  }
}

function blockedResult(run) {
  return { run, blocked: run.failureReason ?? run.stage };
}

function assertSeeds(seeds) {
  if (!Array.isArray(seeds) || seeds.length === 0) {
    throw new Error("advanceRun: seeds are required (a non-empty array) to generate the outline for this run");
  }
}

/**
 * Advances `runId` as far as it can go without a human decision.
 * `deps`: PipelineDeps (see deps.js). `seeds`: outline seed hints, persisted
 * on the run when given at the outline stage; required if the run has none.
 */
export async function advanceRun(runId, deps = {}, { seeds } = {}) {
  const opts = { runsDir: deps.runsDir };

  for (;;) {
    const run = loadRun(runId, opts);
    const stage = run.stage;

    if (stage in WAITING_BY_STAGE) return { run, waitingOn: WAITING_BY_STAGE[stage] };
    if (stage === APPROVAL_GATES.publish.approvedStage) return { run, done: true };
    if (FAILURE_STAGES.has(stage)) return blockedResult(run);

    if (stage === null || stage === undefined || stage === "planning") {
      if (seeds !== undefined) {
        assertSeeds(seeds);
        updateRun(runId, { seeds }, opts);
      } else {
        assertSeeds(run.seeds);
      }
      const effectiveSeeds = seeds ?? run.seeds;
      seeds = undefined; // persisted once; later loop iterations use the stored copy
      const { failed } = await runStage(runId, stage, "outline_failed", opts, () =>
        runOutlineStage(runId, effectiveSeeds, { client: deps.wayContext, runsDir: deps.runsDir }),
      );
      if (failed) return blockedResult(failed);
      continue;
    }

    if (stage === "outline") {
      if (!run.outline || !Array.isArray(run.outline.sections) || run.outline.sections.length === 0) {
        return blockedResult(block(runId, stage, "outline_empty", null, opts));
      }
      requestApproval(runId, "outline", opts);
      continue;
    }

    if (stage === APPROVAL_GATES.outline.approvedStage) {
      const language = run.language ?? deps.language;
      if (!language) {
        const err = new Error(
          "no tutorial language: set it on the run or configure WAYDOCS_AI_LANGUAGE before planning",
        );
        return blockedResult(block(runId, stage, "language_not_configured", err, opts));
      }
      const { failed } = await runStage(runId, stage, "planning_failed", opts, () =>
        runPlanningStage(runId, {
          provider: deps.planProvider,
          language,
          stagingBaseUrl: deps.stagingBaseUrl,
          credentialRefs: deps.credentialRefs ?? [],
          allowlist: deps.allowlist,
          runsDir: deps.runsDir,
        }),
      );
      if (failed) return blockedResult(failed);
      continue;
    }

    if (stage === "planned") {
      requestApproval(runId, "plan", opts);
      continue;
    }

    if (stage === APPROVAL_GATES.plan.approvedStage) {
      // Q-008: fresh fixtures before every execution, including a re-run.
      const reset = await runStage(runId, stage, "fixture_reset_failed", opts, () =>
        resetFixtures(runId, { runsDir: deps.runsDir, runner: deps.fixtureResetRunner }),
      );
      if (reset.failed) return blockedResult(reset.failed);

      const ready = loadRun(runId, opts);
      const { failed } = await runStage(runId, stage, "execution_failed", opts, () =>
        executeTutorialPlan(ready.plan, ready, {
          allowlist: deps.allowlist,
          credentialStore: deps.credentialStore,
          runsDir: deps.runsDir,
          mediaDir: deps.mediaDir,
          browserType: deps.browserType,
          launchOptions: deps.launchOptions,
        }),
      );
      if (failed) return blockedResult(failed);
      continue;
    }

    if (stage === "executed") {
      const { failed } = await runStage(runId, stage, "narration_failed", opts, () =>
        runNarrationStage(runId, run.plan, {
          provider: deps.ttsProvider,
          runsDir: deps.runsDir,
          mediaDir: deps.mediaDir,
          voice: deps.voice,
        }),
      );
      if (failed) return blockedResult(failed);
      continue;
    }

    if (stage === "narrated") {
      const { failed } = await runStage(runId, stage, "assembly_failed", opts, () =>
        runAssemblyStage(runId, {
          runsDir: deps.runsDir,
          mediaDir: deps.mediaDir,
          assemblyOptions: deps.assemblyOptions,
        }),
      );
      if (failed) return blockedResult(failed);
      continue;
    }

    if (stage === "assembled") {
      requestApproval(runId, "publish", opts);
      continue;
    }

    // An in-flight stage (e.g. "executing" after a crash) or one outside the
    // transition table: report it without writing, never guess a next step.
    return { run, blocked: "interrupted" };
  }
}
