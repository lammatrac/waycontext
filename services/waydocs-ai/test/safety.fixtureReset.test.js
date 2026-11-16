import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { triggerRun, getRun } from "../src/orchestrator/runStore.js";
import { assertFixturesReset, GuardrailViolation } from "../src/safety/guardrails.js";
import {
  FixtureResetError,
  resolveResetCommand,
  createShellResetRunner,
  resetFixtures,
} from "../src/safety/fixtureReset.js";

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("resolveResetCommand prefers an explicit option over the env var", () => {
  const prev = process.env.WAYDOCS_AI_FIXTURE_RESET_CMD;
  process.env.WAYDOCS_AI_FIXTURE_RESET_CMD = "from-env";
  try {
    assert.equal(resolveResetCommand({ command: "from-option" }), "from-option");
  } finally {
    if (prev === undefined) delete process.env.WAYDOCS_AI_FIXTURE_RESET_CMD;
    else process.env.WAYDOCS_AI_FIXTURE_RESET_CMD = prev;
  }
});

test("resolveResetCommand falls back to WAYDOCS_AI_FIXTURE_RESET_CMD, else null", () => {
  const prev = process.env.WAYDOCS_AI_FIXTURE_RESET_CMD;
  delete process.env.WAYDOCS_AI_FIXTURE_RESET_CMD;
  try {
    assert.equal(resolveResetCommand({}), null);
    process.env.WAYDOCS_AI_FIXTURE_RESET_CMD = "reset.sh";
    assert.equal(resolveResetCommand({}), "reset.sh");
  } finally {
    if (prev === undefined) delete process.env.WAYDOCS_AI_FIXTURE_RESET_CMD;
    else process.env.WAYDOCS_AI_FIXTURE_RESET_CMD = prev;
  }
});

test("createShellResetRunner throws FixtureResetError when no command is configured", async () => {
  const runner = createShellResetRunner(null);
  await assert.rejects(
    () => runner(),
    (err) => err instanceof FixtureResetError && err.details.reason === "no_reset_command_configured",
  );
});

test("createShellResetRunner runs a real shell command successfully", async () => {
  const runner = createShellResetRunner("true");
  await assert.doesNotReject(() => runner());
});

test("createShellResetRunner throws FixtureResetError with stderr on a non-zero exit", async () => {
  const runner = createShellResetRunner("node -e \"process.stderr.write('boom'); process.exit(1)\"");
  await assert.rejects(
    () => runner(),
    (err) =>
      err instanceof FixtureResetError &&
      err.details.reason === "reset_command_failed" &&
      err.details.stderr.includes("boom"),
  );
});

test("resetFixtures runs the injected runner and marks the run reset on success", async () => {
  const runsDir = tempDir("waydocs-runs-");
  const run = triggerRun({ target: "Reset test" }, { runsDir });

  let called = null;
  const runner = async (r) => {
    called = r.id;
  };

  const updated = await resetFixtures(run.id, { runsDir, runner });

  assert.equal(called, run.id);
  assert.equal(updated.fixturesReset, true);
  assert.equal(typeof updated.fixturesResetAt, "string");

  const persisted = getRun(run.id, { runsDir });
  assert.equal(persisted.fixturesReset, true);

  // Phase 3's precondition now passes for real, off the persisted run.
  assert.doesNotThrow(() => assertFixturesReset(persisted));
});

test("resetFixtures leaves fixturesReset false and records the failure when the runner throws", async () => {
  const runsDir = tempDir("waydocs-runs-");
  const run = triggerRun({ target: "Reset failure test" }, { runsDir });

  const runner = async () => {
    throw new Error("reset script exploded");
  };

  await assert.rejects(
    () => resetFixtures(run.id, { runsDir, runner }),
    (err) => err instanceof FixtureResetError && err.details.reason === "reset_command_failed",
  );

  const persisted = getRun(run.id, { runsDir });
  assert.notEqual(persisted.fixturesReset, true);
  assert.equal(persisted.status, "failed");
  assert.equal(persisted.stage, "blocked");
  assert.equal(persisted.failureReason, "fixture_reset_failed");
  assert.equal(persisted.lastFailure.reason, "reset_command_failed");

  // Phase 3's precondition still blocks -- the guardrail keeps working.
  assert.throws(() => assertFixturesReset(persisted), GuardrailViolation);
});

test("resetFixtures throws FixtureResetError for an unknown run id", async () => {
  const runsDir = tempDir("waydocs-runs-");
  await assert.rejects(
    () => resetFixtures("does-not-exist", { runsDir, runner: async () => {} }),
    (err) => err instanceof FixtureResetError && err.details.reason === "run_not_found",
  );
});
