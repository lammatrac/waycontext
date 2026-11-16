/**
 * Playwright execution runner (REQ-004, REQ-007, AC-003, EDGE-001, EDGE-003,
 * EDGE-004, Q-004, §6.2.5). The phase that actually drives a browser --
 * highest risk in the whole build (contracts.md, Phase 6 risk score 10/12).
 *
 * REQ-004: AI is responsible for understanding/planning; this module is
 * pure, deterministic Playwright execution over an already-validated
 * `tutorial-plan.json` (Phase 1). It never makes a planning decision of its
 * own -- an unresolvable target aborts the run (see Q-004 below), it does
 * not improvise a substitute action.
 *
 * Integration (see contracts.md for the phases these come from):
 *   - Phase 1 `validateTutorialPlan` -- called first, before anything else.
 *   - Phase 3 `assertRunGuardrails` (fixtures reset + every `goto` URL on
 *     the staging allowlist) once pre-flight, `assertStagingTarget`
 *     re-checked per `goto` step as execution proceeds, `assertStepPermitted`
 *     (destructive-step gate) per step.
 *   - Phase 5 `assertCredentialsResolvable` pre-flight,
 *     `resolveCredential` at the moment of use inside the `type` step
 *     handler only -- the resolved value is never assigned to anything that
 *     reaches `updateRun` or an error message without going through
 *     `redactSecret` first.
 *   - Phase 2 `updateRun` -- status/stage transitions on the run record.
 *
 * Q-004 (change detection / re-plan vs. re-execute -- owned by this phase):
 * adopts §19.1's proposed signal (an unresolvable target IS the "changed"
 * signal, no separate diffing mechanism) but not its literal "re-plan"
 * action, because re-planning requires an AI planning pass this module does
 * not have and REQ-004 says this module must not attempt on its own. Concrete
 * behavior: on a Playwright action timeout resolving a step's target/url,
 * abort the run immediately (no skip, no blind continuation past it), and
 * record `run.changed = { stepIndex, action, target, reason:
 * "target_unresolved" }` alongside `stage: "changed"` -- the machine-readable
 * signal a later re-planning trigger (Maintenance mode / Phase 10) consumes.
 * This also gives Generate mode EDGE-001's behavior "for free", per §19.1.
 *
 * AC-007 designated-test-account gap (reassigned to this phase by Phase 5,
 * since only a live browser session can observe which account is actually
 * logged in): implemented as an explicit, operator-configured check
 * (`options.designatedAccount`), not an automatic one -- nothing in Phase
 * 1's schema marks "this step completes login" or carries an expected
 * account identity, so there is no signal to key automatic detection off of.
 * Closed for operators who configure it; open for the config-free case.
 */
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

import { validateTutorialPlan } from "../tutorial/schema.js";
import { assertRunGuardrails, assertStagingTarget, assertStepPermitted } from "../safety/guardrails.js";
import { resolveCredential, assertCredentialsResolvable, isCredentialStep, redactSecret } from "../secrets/credentialStore.js";
import { assertOutlineApproved, assertPlanApproved } from "../approval/approvalGate.js";
import { updateRun } from "../orchestrator/runStore.js";
import { buildFailurePatch } from "../observability/failureTaxonomy.js";

export class ExecutionError extends Error {
  constructor(reason, details = {}) {
    super(reason);
    this.name = "ExecutionError";
    this.details = { reason, ...details };
  }
}

const DEFAULT_MEDIA_DIR = path.join(
  path.dirname(new URL(import.meta.url).pathname),
  "..",
  "..",
  ".media",
);

function resolveMediaDir(options) {
  return (options && options.mediaDir) || process.env.WAYDOCS_AI_MEDIA_DIR || DEFAULT_MEDIA_DIR;
}

function isTimeoutError(err) {
  return Boolean(err) && (err.name === "TimeoutError" || /Timeout .*exceeded/i.test(err.message || ""));
}

// Reasons that mean "refused to run / stopped before or independent of a
// UI-state problem" -- distinct from `stage: "changed"` (Q-004) and from a
// generic runtime failure.
const BLOCKED_REASONS = new Set([
  "guardrail_violation",
  "credentials_unresolvable",
  "credential_not_found",
  "invalid_credential_ref",
  "invalid_plan",
  "designated_account_mismatch",
  "outline_not_approved",
  "plan_not_approved",
  "plan_hash_mismatch",
]);

function classifyFailureReason(err) {
  if (err && err.name === "GuardrailViolation") return "guardrail_violation";
  if (err && err.details && err.details.reason) return err.details.reason;
  return "execution_failed";
}

function stageForReason(reason) {
  return BLOCKED_REASONS.has(reason) ? "blocked" : "failed";
}

/** Builds a Playwright locator for a step's `target` (visible text / label). */
function locateTarget(page, step) {
  if (step.action === "click") return page.getByText(step.target, { exact: false }).first();
  return page.getByLabel(step.target, { exact: false }).first();
}

/**
 * AC-007 partial check: verifies `expectedText` is visible on `page`.
 * Exported for direct unit testing against a duck-typed fake `page` (only
 * `getByText(text, opts).count()` is required).
 */
export async function verifyDesignatedAccount(page, designatedAccount) {
  if (!designatedAccount) return;
  const { expectedText } = designatedAccount;
  const count = await page.getByText(expectedText, { exact: false }).count();
  if (count === 0) {
    throw new ExecutionError("designated_account_mismatch", {
      expectedText,
      hint:
        "the account visible on the page after the configured step did not match the " +
        "designated test account (AC-007) -- refusing to continue",
    });
  }
}

/**
 * Executes a validated `tutorial-plan.json` against a real Playwright
 * browser and records the session. `run` is a run record from Phase 2's
 * `runStore.js` (must already exist, e.g. via `triggerRun`).
 *
 * `options`:
 *   - `allowlist` -- staging-URL allowlist (Phase 3's `assertRunGuardrails`/
 *     `assertStagingTarget`).
 *   - `credentialStore` -- passed through to Phase 5's credential functions;
 *     omit to use the default env-var-backed store.
 *   - `planApproved` -- may only LOWER permission: an explicit `false`
 *     forbids destructive steps even for an approved plan. It can never
 *     grant it; `assertPlanApproved` always runs and is the only source of
 *     plan approval.
 *   - `runsDir`, `mediaDir` -- override Phase 2's runs dir / this phase's
 *     recording output dir (else `WAYDOCS_AI_RUNS_DIR` / `WAYDOCS_AI_MEDIA_DIR`
 *     env vars, else package-relative defaults).
 *   - `browserType` -- defaults to Playwright's `chromium`; overridable for
 *     testing/other engines.
 *   - `launchOptions` -- passed to `browserType.launch()`; defaults to
 *     `{ headless: true }`.
 *   - `actionTimeoutMs` -- per-action timeout passed to Playwright's
 *     auto-waiting locator actions; no manual sleeps anywhere in this
 *     module -- Playwright's own polling honors this.
 *   - `designatedAccount` -- `{ checkAfterStepIndex, expectedText }`, AC-007
 *     partial check (see module docstring); omit to skip it entirely.
 *
 * Returns `{ status: "succeeded", run, recording, credentialSteps }` on
 * success. Throws (and always leaves the run record in a terminal `failed`
 * state) otherwise -- see the thrown error's `.details.reason` /
 * `run.stage` for why.
 */
export async function executeTutorialPlan(rawPlan, run, options = {}) {
  const {
    allowlist,
    credentialStore,
    planApproved: planApprovedOverride,
    runsDir,
    browserType = chromium,
    launchOptions = { headless: true },
    actionTimeoutMs = 30000,
    designatedAccount = null,
  } = options;

  if (!run || !run.id) {
    throw new ExecutionError("invalid_run", {
      hint: "executeTutorialPlan requires an existing run record (see runStore.js triggerRun)",
    });
  }

  // 1. Validate the plan (Phase 1) before executing anything.
  let plan;
  try {
    plan = validateTutorialPlan(rawPlan);
  } catch (err) {
    updateRun(run.id, { status: "failed", stage: "blocked", failureReason: "invalid_plan", ...buildFailurePatch(err) }, { runsDir });
    throw err;
  }

  // 1b. Outline-approval gate (Q-002/Q-006, Phase 9's `assertOutlineApproved`,
  // wired in here per this phase's own brief -- see contracts.md, Phase 9's
  // "Known integration gap"). Checked before guardrails/credentials so an
  // un-approved run is reported for exactly that reason, not masked by a
  // downstream pre-flight failure it would also happen to trip.
  try {
    assertOutlineApproved(run);
  } catch (err) {
    const reason = (err.details && err.details.reason) || "outline_not_approved";
    updateRun(run.id, { status: "failed", stage: "blocked", failureReason: reason, ...buildFailurePatch(err) }, { runsDir });
    throw err;
  }

  // 1c. Plan-approval gate: the run must be at `plan_approved` and this exact
  // plan (by hash) must be the one approved. Always enforced; the
  // `planApproved` option can only lower permission afterwards.
  try {
    assertPlanApproved(run, plan);
  } catch (err) {
    const reason = (err.details && err.details.reason) || "plan_not_approved";
    updateRun(run.id, { status: "failed", stage: "blocked", failureReason: reason, ...buildFailurePatch(err) }, { runsDir });
    throw err;
  }
  const planApproved = planApprovedOverride !== false;

  // 2/3 pre-flight. Guardrails (Phase 3) + credential resolvability (Phase 5)
  // are both checked before a browser is ever launched.
  try {
    assertRunGuardrails({ plan, run, allowlist });
    assertCredentialsResolvable(plan, { store: credentialStore });
  } catch (err) {
    const reason = classifyFailureReason(err);
    updateRun(run.id, { status: "failed", stage: stageForReason(reason), failureReason: reason, ...buildFailurePatch(err) }, { runsDir });
    throw err;
  }

  updateRun(run.id, { status: "running", stage: "executing" }, { runsDir });

  const mediaDir = resolveMediaDir(options);
  const runMediaDir = path.join(mediaDir, run.id);
  fs.mkdirSync(runMediaDir, { recursive: true });
  const tracePath = path.join(runMediaDir, "trace.zip");

  let browser = null;
  let context = null;
  let page = null;
  let video = null;
  let outcome = null; // { type: "changed", ... } | { type: "error", error } | null (=> succeeded)

  try {
    browser = await browserType.launch(launchOptions);
    context = await browser.newContext({ recordVideo: { dir: runMediaDir } });
    await context.tracing.start({ screenshots: true, snapshots: true });
    page = await context.newPage();
    video = page.video();

    const credentialSteps = [];

    for (let index = 0; index < plan.steps.length; index++) {
      const step = plan.steps[index];

      // Per-step destructive-action gate (Phase 3).
      assertStepPermitted(step, { planApproved, index });

      if (step.action === "goto") {
        // Re-checked per goto step as execution proceeds, not just once at
        // the start (Phase 3's contract), in case the allowlist changed
        // mid-run.
        assertStagingTarget(step.url, allowlist);
        try {
          await page.goto(step.url, { timeout: actionTimeoutMs });
        } catch (err) {
          if (isTimeoutError(err)) {
            outcome = { type: "changed", stepIndex: index, action: step.action, target: step.url };
            break;
          }
          throw err;
        }
      } else if (step.action === "click") {
        try {
          await locateTarget(page, step).click({ timeout: actionTimeoutMs });
        } catch (err) {
          if (isTimeoutError(err)) {
            outcome = { type: "changed", stepIndex: index, action: step.action, target: step.target };
            break;
          }
          throw err;
        }
      } else if (step.action === "type") {
        const credentialDerived = isCredentialStep(step);
        // Resolved only here, at the moment of use -- never stored, never
        // logged, never placed on the run record.
        const value = credentialDerived ? resolveCredential(step.credentialRef, { store: credentialStore }) : step.value;
        const startedAt = new Date().toISOString();
        try {
          await locateTarget(page, step).fill(value, { timeout: actionTimeoutMs });
        } catch (err) {
          if (isTimeoutError(err)) {
            outcome = { type: "changed", stepIndex: index, action: step.action, target: step.target };
            break;
          }
          const message = credentialDerived ? redactSecret(err.message, value) : err.message;
          throw new ExecutionError("step_failed", { stepIndex: index, action: step.action, message });
        }
        if (credentialDerived) {
          credentialSteps.push({ stepIndex: index, startedAt, endedAt: new Date().toISOString() });
        }
      }

      if (designatedAccount && designatedAccount.checkAfterStepIndex === index) {
        await verifyDesignatedAccount(page, designatedAccount);
      }
    }

    if (outcome === null) {
      // Attach for the post-loop result assembly below (outside this try).
      outcome = { type: "succeeded", credentialSteps };
    } else if (outcome.type === "changed") {
      outcome.credentialSteps = credentialSteps;
    }
  } catch (err) {
    outcome = { type: "error", error: err, credentialSteps: outcome && outcome.credentialSteps ? outcome.credentialSteps : [] };
  } finally {
    if (context) {
      try {
        await context.tracing.stop({ path: tracePath });
      } catch {
        // best-effort -- do not mask the real outcome over a tracing failure
      }
    }
    if (page) await page.close().catch(() => {});
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }

  let videoPath = null;
  if (video) {
    try {
      videoPath = await video.path();
    } catch {
      videoPath = null;
    }
  }
  const recording = { videoPath, tracePath: fs.existsSync(tracePath) ? tracePath : null };

  if (outcome.type === "succeeded") {
    const updated = updateRun(
      run.id,
      { status: "succeeded", stage: "executed", recording, credentialSteps: outcome.credentialSteps },
      { runsDir },
    );
    return { status: "succeeded", run: updated, recording, credentialSteps: outcome.credentialSteps };
  }

  if (outcome.type === "changed") {
    const updated = updateRun(
      run.id,
      {
        status: "failed",
        stage: "changed",
        changed: {
          stepIndex: outcome.stepIndex,
          action: outcome.action,
          target: outcome.target,
          reason: "target_unresolved",
        },
        recording,
        credentialSteps: outcome.credentialSteps,
      },
      { runsDir },
    );
    const err = new ExecutionError("target_unresolved", {
      stepIndex: outcome.stepIndex,
      action: outcome.action,
      target: outcome.target,
    });
    err.run = updated;
    throw err;
  }

  // outcome.type === "error"
  const original = outcome.error;
  const reason = classifyFailureReason(original);
  const updated = updateRun(
    run.id,
    {
      status: "failed",
      stage: stageForReason(reason),
      failureReason: reason,
      recording,
      credentialSteps: outcome.credentialSteps,
      ...buildFailurePatch(original),
    },
    { runsDir },
  );
  original.run = updated;
  throw original;
}
