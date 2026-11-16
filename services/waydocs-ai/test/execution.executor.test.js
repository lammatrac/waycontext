import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { newTutorialPlan } from "../src/tutorial/schema.js";
import { GuardrailViolation } from "../src/safety/guardrails.js";
import { CredentialResolutionError } from "../src/secrets/credentialStore.js";
import { requestApproval, approveRun } from "../src/approval/approvalGate.js";
import { hashPlan } from "../src/tutorial/planHash.js";
import { triggerRun, getRun, updateRun } from "../src/orchestrator/runStore.js";
import { executeTutorialPlan, verifyDesignatedAccount, ExecutionError } from "../src/execution/executor.js";
import { startLoginFixtureServer } from "./fixtures/loginFixtureServer.js";

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function markFixturesReset(run, runsDir) {
  return updateRun(run.id, { fixturesReset: true, fixturesResetAt: new Date().toISOString() }, { runsDir });
}

// Approves a run through the real gates: outline approved, then the concrete
// plan stored on the run (with its hash), requested and approved. Returns the
// post-approval run record.
function approveForExecution(run, plan, runsDir) {
  const opts = { runsDir };
  updateRun(run.id, { stage: "outline" }, opts);
  requestApproval(run.id, "outline", opts);
  approveRun(run.id, "outline", opts);
  updateRun(run.id, { plan, planHash: hashPlan(plan), stage: "planned" }, opts);
  requestApproval(run.id, "plan", opts);
  return approveRun(run.id, "plan", opts);
}

test("executeTutorialPlan rejects an invalid plan before touching guardrails or a browser", async () => {
  const runsDir = tempDir("waydocs-runs-");
  const run = triggerRun({ target: "Invalid plan test" }, { runsDir });

  await assert.rejects(
    () => executeTutorialPlan({ title: "", language: "en", steps: [] }, run, { runsDir }),
  );

  const persisted = getRun(run.id, { runsDir });
  assert.equal(persisted.status, "failed");
  assert.equal(persisted.stage, "blocked");
  assert.equal(persisted.failureReason, "invalid_plan");
});

test("executeTutorialPlan refuses to execute when the run's outline has not been approved (Q-002 gap, Phase 9's assertOutlineApproved)", async () => {
  const runsDir = tempDir("waydocs-runs-");
  // Deliberately NOT outline-approved, and NOT fixtures-reset either --
  // proves outline-approval is checked (and reported) ahead of the
  // fixtures/guardrail pre-flight, not just eventually reached.
  const run = triggerRun({ target: "Outline not approved" }, { runsDir });
  const plan = newTutorialPlan({
    title: "t",
    language: "en",
    steps: [{ action: "goto", url: "http://127.0.0.1:1/" }],
  });

  await assert.rejects(
    () => executeTutorialPlan(plan, run, { runsDir, allowlist: ["127.0.0.1"] }),
    (err) => err.details && err.details.reason === "outline_not_approved",
  );

  const persisted = getRun(run.id, { runsDir });
  assert.equal(persisted.status, "failed");
  assert.equal(persisted.stage, "blocked");
  assert.equal(persisted.failureReason, "outline_not_approved");
});

test("executeTutorialPlan rejects when the run's fixtures have not been reset (Q-008 guardrail)", async () => {
  const runsDir = tempDir("waydocs-runs-");
  let run = triggerRun({ target: "Fixtures not reset" }, { runsDir });
  const plan = newTutorialPlan({
    title: "t",
    language: "en",
    steps: [{ action: "goto", url: "http://127.0.0.1:1/" }],
  });
  run = approveForExecution(run, plan, runsDir);

  await assert.rejects(
    () => executeTutorialPlan(plan, run, { runsDir, allowlist: ["127.0.0.1"] }),
    GuardrailViolation,
  );

  const persisted = getRun(run.id, { runsDir });
  assert.equal(persisted.status, "failed");
  assert.equal(persisted.stage, "blocked");
});

test("executeTutorialPlan rejects a goto step whose URL is off the staging allowlist (AC-007)", async () => {
  const runsDir = tempDir("waydocs-runs-");
  let run = triggerRun({ target: "Off allowlist" }, { runsDir });
  run = markFixturesReset(run, runsDir);
  const plan = newTutorialPlan({
    title: "t",
    language: "en",
    steps: [{ action: "goto", url: "http://not-allowed.example.com/" }],
  });
  run = approveForExecution(run, plan, runsDir);

  await assert.rejects(
    () => executeTutorialPlan(plan, run, { runsDir, allowlist: ["127.0.0.1"] }),
    GuardrailViolation,
  );
});

test("executeTutorialPlan rejects when a credentialRef cannot be resolved", async () => {
  const runsDir = tempDir("waydocs-runs-");
  let run = triggerRun({ target: "Missing credential" }, { runsDir });
  run = markFixturesReset(run, runsDir);
  const plan = newTutorialPlan({
    title: "t",
    language: "en",
    steps: [
      { action: "goto", url: "http://127.0.0.1:1/" },
      { action: "type", target: "Password", credentialRef: "DEFINITELY_MISSING_TEST_REF" },
    ],
  });
  run = approveForExecution(run, plan, runsDir);

  await assert.rejects(
    () => executeTutorialPlan(plan, run, { runsDir, allowlist: ["127.0.0.1"] }),
    CredentialResolutionError,
  );
});

test("executeTutorialPlan refuses a destructive step that is not in an approved plan (Q-003/EDGE-002)", async () => {
  const runsDir = tempDir("waydocs-runs-");
  let run = triggerRun({ target: "Destructive without approval" }, { runsDir });
  run = markFixturesReset(run, runsDir);
  // Fully approved through the real gates; the destructive-step gate is
  // exercised via an explicit `planApproved: false` override below, which may
  // only lower permission.
  const plan = newTutorialPlan({
    title: "t",
    language: "en",
    // No preceding `goto` needed -- assertStepPermitted throws before this
    // step's click is ever attempted against the (blank) page.
    steps: [{ action: "click", target: "Delete Account" }],
  });
  run = approveForExecution(run, plan, runsDir);

  await assert.rejects(
    () => executeTutorialPlan(plan, run, { runsDir, allowlist: ["127.0.0.1"], planApproved: false }),
    GuardrailViolation,
  );

  const persisted = getRun(run.id, { runsDir });
  assert.equal(persisted.status, "failed");
  assert.equal(persisted.stage, "blocked");
  assert.equal(persisted.failureReason, "guardrail_violation");
});


test("verifyDesignatedAccount resolves when expectedText is visible, rejects when it is not (AC-007 primitive)", async () => {
  const fakePageHit = { getByText: () => ({ count: async () => 1 }) };
  await assert.doesNotReject(() => verifyDesignatedAccount(fakePageHit, { expectedText: "testuser" }));

  const fakePageMiss = { getByText: () => ({ count: async () => 0 }) };
  await assert.rejects(
    () => verifyDesignatedAccount(fakePageMiss, { expectedText: "testuser" }),
    (err) => err instanceof ExecutionError && err.details.reason === "designated_account_mismatch",
  );

  // No designatedAccount configured => no-op, never throws.
  await assert.doesNotReject(() => verifyDesignatedAccount(fakePageMiss, null));
});

test("executeTutorialPlan runs a full goto+type(value)+type(credentialRef)+click flow against a local fixture", async (t) => {
  const fixture = await startLoginFixtureServer();
  t.after(() => fixture.close());

  const runsDir = tempDir("waydocs-runs-");
  const mediaDir = tempDir("waydocs-media-");
  let run = triggerRun({ target: "Fixture login flow" }, { runsDir });
  run = markFixturesReset(run, runsDir);

  process.env.WAYDOCS_AI_CREDENTIAL_FIXTURE_TEST_PASSWORD = "dummy-secret-value";
  t.after(() => delete process.env.WAYDOCS_AI_CREDENTIAL_FIXTURE_TEST_PASSWORD);

  const plan = newTutorialPlan({
    title: "Fixture login flow",
    language: "en",
    steps: [
      { action: "goto", url: `${fixture.url}/` },
      { action: "type", target: "Username", value: "testuser" },
      { action: "type", target: "Password", credentialRef: "FIXTURE_TEST_PASSWORD" },
      { action: "click", target: "Log In" },
    ],
  });
  run = approveForExecution(run, plan, runsDir);

  const result = await executeTutorialPlan(plan, run, {
    runsDir,
    mediaDir,
    allowlist: ["127.0.0.1"],
    designatedAccount: { checkAfterStepIndex: 3, expectedText: "testuser" },
  });

  assert.equal(result.status, "succeeded");

  // Real fixture-state assertion, not just "it didn't throw": the server
  // itself observed the click's client-side navigation to /dashboard.
  assert.equal(fixture.lastDashboardUser(), "testuser");

  // Recording artifacts actually exist on disk.
  assert.ok(result.recording.videoPath, "expected a video path");
  assert.ok(fs.existsSync(result.recording.videoPath), "video file should exist");
  assert.ok(fs.statSync(result.recording.videoPath).size > 0, "video file should be non-empty");
  assert.ok(result.recording.tracePath, "expected a trace path");
  assert.ok(fs.existsSync(result.recording.tracePath), "trace file should exist");

  // Credential-derived step timing metadata recorded, for Phase 8 -- no value.
  assert.equal(result.credentialSteps.length, 1);
  assert.equal(result.credentialSteps[0].stepIndex, 2);
  assert.ok(result.credentialSteps[0].startedAt);
  assert.ok(result.credentialSteps[0].endedAt);

  const persisted = getRun(run.id, { runsDir });
  assert.equal(persisted.status, "succeeded");
  assert.equal(persisted.stage, "executed");

  // No secret leakage into the run record on disk anywhere.
  const runFileContents = fs.readFileSync(path.join(runsDir, `${run.id}.json`), "utf8");
  assert.ok(!runFileContents.includes("dummy-secret-value"), "run file must never contain the resolved secret");
});

test("executeTutorialPlan treats an unresolvable target as 'changed' and aborts without running later steps (Q-004)", async (t) => {
  const fixture = await startLoginFixtureServer();
  t.after(() => fixture.close());

  const runsDir = tempDir("waydocs-runs-");
  const mediaDir = tempDir("waydocs-media-");
  let run = triggerRun({ target: "Unresolvable target" }, { runsDir });
  run = markFixturesReset(run, runsDir);

  const plan = newTutorialPlan({
    title: "Broken plan",
    language: "en",
    steps: [
      { action: "goto", url: `${fixture.url}/` },
      { action: "click", target: "This Button Does Not Exist Anymore" },
      { action: "click", target: "Log In" }, // must never run
    ],
  });
  run = approveForExecution(run, plan, runsDir);

  await assert.rejects(
    () => executeTutorialPlan(plan, run, { runsDir, mediaDir, allowlist: ["127.0.0.1"], actionTimeoutMs: 300 }),
    (err) => err instanceof ExecutionError && err.details.reason === "target_unresolved" && err.details.stepIndex === 1,
  );

  assert.equal(fixture.lastDashboardUser(), null, "the step after the unresolved one must never have executed");

  const persisted = getRun(run.id, { runsDir });
  assert.equal(persisted.status, "failed");
  assert.equal(persisted.stage, "changed");
  assert.equal(persisted.changed.stepIndex, 1);
  assert.equal(persisted.changed.reason, "target_unresolved");
});

test("executeTutorialPlan blocks on a designated-account mismatch before any further step runs (AC-007)", async (t) => {
  const fixture = await startLoginFixtureServer();
  t.after(() => fixture.close());

  const runsDir = tempDir("waydocs-runs-");
  const mediaDir = tempDir("waydocs-media-");
  let run = triggerRun({ target: "Wrong account" }, { runsDir });
  run = markFixturesReset(run, runsDir);

  const plan = newTutorialPlan({
    title: "Login as wrong account",
    language: "en",
    steps: [
      { action: "goto", url: `${fixture.url}/` },
      { action: "type", target: "Username", value: "testuser" },
      { action: "click", target: "Log In" },
      { action: "click", target: "Log In" }, // must never run (unreachable but proves no further steps happen)
    ],
  });
  run = approveForExecution(run, plan, runsDir);

  await assert.rejects(
    () =>
      executeTutorialPlan(plan, run, {
        runsDir,
        mediaDir,
        allowlist: ["127.0.0.1"],
        designatedAccount: { checkAfterStepIndex: 2, expectedText: "not-the-designated-account" },
      }),
    (err) => err instanceof ExecutionError && err.details.reason === "designated_account_mismatch",
  );

  const persisted = getRun(run.id, { runsDir });
  assert.equal(persisted.status, "failed");
  assert.equal(persisted.stage, "blocked");
  assert.equal(persisted.failureReason, "designated_account_mismatch");
});

test("executeTutorialPlan blocks when only the outline is approved", async () => {
  const runsDir = tempDir("waydocs-runs-");
  let run = triggerRun({ target: "Outline only" }, { runsDir });
  run = markFixturesReset(run, runsDir);
  updateRun(run.id, { stage: "outline" }, { runsDir });
  requestApproval(run.id, "outline", { runsDir });
  run = approveRun(run.id, "outline", { runsDir });
  const plan = newTutorialPlan({
    title: "t",
    language: "en",
    steps: [{ action: "goto", url: "http://127.0.0.1:1/" }],
  });
  let launched = false;
  const browserType = { launch: async () => { launched = true; throw new Error("must not launch"); } };

  await assert.rejects(
    () => executeTutorialPlan(plan, run, { runsDir, allowlist: ["127.0.0.1"], browserType }),
    (err) => err.details && err.details.reason === "plan_not_approved",
  );

  assert.equal(launched, false);
  const persisted = getRun(run.id, { runsDir });
  assert.equal(persisted.stage, "blocked");
  assert.equal(persisted.failureReason, "plan_not_approved");
});

test("executeTutorialPlan blocks when the plan was modified after approval", async () => {
  const runsDir = tempDir("waydocs-runs-");
  let run = triggerRun({ target: "Tampered plan" }, { runsDir });
  run = markFixturesReset(run, runsDir);
  const plan = newTutorialPlan({
    title: "t",
    language: "en",
    steps: [{ action: "goto", url: "http://127.0.0.1:1/" }],
  });
  run = approveForExecution(run, plan, runsDir);
  const tampered = { ...plan, steps: [{ action: "goto", url: "http://127.0.0.1:2/" }] };
  let launched = false;
  const browserType = { launch: async () => { launched = true; throw new Error("must not launch"); } };

  await assert.rejects(
    () => executeTutorialPlan(tampered, run, { runsDir, allowlist: ["127.0.0.1"], browserType }),
    (err) => err.details && err.details.reason === "plan_hash_mismatch",
  );
  assert.equal(launched, false);
  const persisted = getRun(run.id, { runsDir });
  assert.equal(persisted.stage, "blocked");
  assert.equal(persisted.failureReason, "plan_hash_mismatch");
});

test("executeTutorialPlan permits a destructive step for a fully plan-approved run with no override", async (t) => {
  const fixture = await startLoginFixtureServer();
  t.after(() => fixture.close());
  const runsDir = tempDir("waydocs-runs-");
  const mediaDir = tempDir("waydocs-media-");
  let run = triggerRun({ target: "Destructive approved" }, { runsDir });
  run = markFixturesReset(run, runsDir);
  const plan = newTutorialPlan({
    title: "t",
    language: "en",
    steps: [
      { action: "goto", url: `${fixture.url}/` },
      { action: "click", target: "Delete Account" },
    ],
  });
  run = approveForExecution(run, plan, runsDir);

  // The destructive guard passes; the fixture has no such button, so the
  // step is reached and fails as an unresolved target, not a guardrail.
  await assert.rejects(
    () => executeTutorialPlan(plan, run, { runsDir, mediaDir, allowlist: ["127.0.0.1"], actionTimeoutMs: 300 }),
    (err) => err instanceof ExecutionError && err.details.reason === "target_unresolved" && err.details.stepIndex === 1,
  );
});
