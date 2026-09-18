/**
 * Q-008 reset-hook implementation (§19.1's resolution, the half Phase 3
 * left open on purpose): the actual fixture/seed reset mechanism that
 * flips `run.fixturesReset` from false to true, which Phase 3's
 * `assertFixturesReset` precondition (already `done`,
 * `../safety/guardrails.js`) checks before a run is allowed to proceed.
 *
 * §19.1's Q-008 resolution: "an automated reset hook/script per project
 * configured at onboarding" -- not left to the operator, and promising
 * run-level repeatability (same plan against freshly reset fixtures
 * yields the same output), never plan-level idempotency (a plan that
 * publishes content will always mutate state on a given run).
 *
 * This module does not know or care *how* a project resets its fixtures
 * (SQL script, API call, DB snapshot restore, etc.) -- it defines the
 * calling convention (an injectable async `runner(run) => void`,
 * defaulting to shelling out to a configured command) and the run-record
 * bookkeeping Phase 3's contract already specified: success sets
 * `fixturesReset: true` + `fixturesResetAt`; failure leaves the flag
 * false/absent so the guardrail keeps blocking, and records the failure
 * on the run for observability (§15/§6.2.8 hardening, item 4).
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { getRun, updateRun } from "../orchestrator/runStore.js";
import { buildFailurePatch } from "../observability/failureTaxonomy.js";

const execFileAsync = promisify(execFile);

export class FixtureResetError extends Error {
  constructor(reason, details = {}) {
    super(reason);
    this.name = "FixtureResetError";
    this.details = { reason, ...details };
  }
}

/**
 * Resolves the configured reset command: an explicit `options.command`,
 * else the `WAYDOCS_AI_FIXTURE_RESET_CMD` env var (mirrors this
 * package's other `WAYDOCS_AI_*` config conventions -- runs dir, media
 * dir, staging allowlist, credential env prefix), else `null`
 * (unconfigured).
 */
export function resolveResetCommand(options) {
  if (options && typeof options.command === "string") return options.command;
  return process.env.WAYDOCS_AI_FIXTURE_RESET_CMD || null;
}

/**
 * Builds a `runner(run) => Promise<void>` that shells out to `command`
 * (via the OS shell, so an operator can configure e.g. a script path with
 * arguments, or `npm run reset-fixtures`). `command` is operator-supplied
 * config (env var or explicit option), never derived from AI-authored
 * plan content -- same trust boundary as this package's other
 * `WAYDOCS_AI_*` env vars (credentials, staging allowlist). Throws
 * `FixtureResetError` if unconfigured or on a non-zero exit.
 */
export function createShellResetRunner(command) {
  return async function shellResetRunner() {
    if (!command) {
      throw new FixtureResetError("no_reset_command_configured", {
        hint: "set WAYDOCS_AI_FIXTURE_RESET_CMD, or pass { command } / { runner } to resetFixtures",
      });
    }
    try {
      await execFileAsync(command, { shell: true });
    } catch (err) {
      throw new FixtureResetError("reset_command_failed", {
        command,
        exitCode: typeof err.code === "number" ? err.code : null,
        stderr: (err.stderr || "").toString().slice(0, 2000),
      });
    }
  };
}

/**
 * Runs the fixture/seed reset for `runId` and records the outcome on the
 * run record.
 *
 * `options.runner` (an async `(run) => void`) is the actual reset
 * mechanism -- omit to shell out to `options.command` /
 * `WAYDOCS_AI_FIXTURE_RESET_CMD` via `createShellResetRunner`.
 *
 * On success: `updateRun(runId, { fixturesReset: true, fixturesResetAt:
 * <ISO8601> })` -- satisfies Phase 3's `assertFixturesReset` precondition.
 *
 * On failure: leaves `fixturesReset` false/absent, records `status:
 * "failed", stage: "blocked", failureReason: "fixture_reset_failed"`
 * (the same pre-flight-failure vocabulary Phase 6 already uses) plus a
 * structured `lastFailure` entry (this phase's failure-taxonomy
 * consolidation), then rethrows -- so `assertFixturesReset` continues to
 * block execution and the failure is durably observable in `run.history`.
 */
export async function resetFixtures(runId, options = {}) {
  const { runsDir, runner } = options;

  const run = getRun(runId, { runsDir });
  if (!run) {
    throw new FixtureResetError("run_not_found", { runId });
  }

  const resetRunner = runner || createShellResetRunner(resolveResetCommand(options));

  try {
    await resetRunner(run);
  } catch (err) {
    const wrapped =
      err instanceof FixtureResetError ? err : new FixtureResetError("reset_command_failed", { message: err.message });
    updateRun(
      runId,
      {
        fixturesReset: false,
        status: "failed",
        stage: "blocked",
        failureReason: "fixture_reset_failed",
        ...buildFailurePatch(wrapped),
      },
      { runsDir },
    );
    throw wrapped;
  }

  return updateRun(runId, { fixturesReset: true, fixturesResetAt: new Date().toISOString() }, { runsDir });
}
