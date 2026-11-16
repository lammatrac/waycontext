import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { triggerRun, getRun, updateRun } from "../src/orchestrator/runStore.js";
import { approveRun, rejectRun, requestApproval } from "../src/approval/approvalGate.js";
import { createFakePlanProvider } from "../src/planning/planner.js";
import { createLocalTtsProvider } from "../src/narration/ttsProvider.js";
import { advanceRun } from "../src/orchestrator/pipeline.js";
import { createPipelineDeps, parseCredentialRefs, parseTtsVoices } from "../src/orchestrator/deps.js";
import { retryRun } from "../src/orchestrator/retry.js";
import { createEnvCredentialStore } from "../src/secrets/credentialStore.js";
import { startLoginFixtureServer } from "./fixtures/loginFixtureServer.js";
import { hashPlan } from "../src/tutorial/planHash.js";
import { validateTutorialPlan } from "../src/tutorial/schema.js";

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const SEEDS = [{ section: "Getting Started", workflow: "Login", text: "Log In" }];

function candidate() {
  return {
    element_id: "el-login",
    title: "Log In",
    match_score: 0.9,
    visible_text: "Log In",
    ownership: "application",
    screens: [{ screen_id: "scr-login", route: "/", page_title: "Login", menu_title: null }],
  };
}

// Stub WayContext UI-index client: every seed hits (or misses) one candidate.
function fakeWayContext({ hit = true } = {}) {
  const calls = [];
  return {
    calls,
    async findUiElement(text) {
      calls.push(text);
      return { enabled: true, status: "ok", candidates: hit ? [candidate()] : [] };
    },
    async getUiContext() {
      return null;
    },
  };
}

function loginPlan(baseUrl) {
  return {
    title: "Getting Started",
    language: "en",
    steps: [
      { action: "goto", url: `${baseUrl}/`, narration: "Open the login page." },
      { action: "type", target: "Username", value: "testuser", narration: "Enter your username." },
      { action: "click", target: "Log In", narration: "Log in." },
    ],
  };
}

function makeDeps(overrides = {}) {
  const fixtureResets = [];
  return {
    wayContext: fakeWayContext(),
    planProvider: createFakePlanProvider([]),
    ttsProvider: createLocalTtsProvider(),
    allowlist: ["127.0.0.1"],
    stagingBaseUrl: "http://127.0.0.1:1",
    credentialRefs: [],
    language: "en",
    runsDir: tempDir("waydocs-pipeline-runs-"),
    mediaDir: tempDir("waydocs-pipeline-media-"),
    fixtureResets,
    fixtureResetRunner: async (run) => {
      fixtureResets.push(run.id);
    },
    ...overrides,
  };
}

// A browserType whose launch is recorded, then refused -- proves "no browser".
function trackingBrowserType() {
  const launches = [];
  return {
    launches,
    async launch() {
      launches.push(Date.now());
      throw new Error("browser must not launch in this test");
    },
  };
}

// The happy-path plan also types a credential, so masking and credential
// binding run end to end.
function loginPlanWithCredential(baseUrl) {
  const plan = loginPlan(baseUrl);
  plan.steps.splice(2, 0, {
    action: "type",
    target: "Password",
    credentialRef: "FIXTURE_PASSWORD",
    narration: "Enter your password.",
  });
  return plan;
}

const CREDENTIAL_ENV = "WAYDOCS_AI_CREDENTIAL_FIXTURE_PASSWORD";

test("advanceRun: happy path stops at each gate in order and finishes after publish approval", async (t) => {
  const fixture = await startLoginFixtureServer();
  t.after(() => fixture.close());
  const previous = process.env[CREDENTIAL_ENV];
  process.env[CREDENTIAL_ENV] = "fixture-secret-value";
  t.after(() => {
    if (previous === undefined) delete process.env[CREDENTIAL_ENV];
    else process.env[CREDENTIAL_ENV] = previous;
  });

  const deps = makeDeps({
    stagingBaseUrl: fixture.url,
    planProvider: createFakePlanProvider([loginPlanWithCredential(fixture.url)]),
    credentialRefs: [{ ref: "FIXTURE_PASSWORD", allowedTargets: ["Password"] }],
    credentialStore: createEnvCredentialStore(process.env),
  });
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);

  let result = await advanceRun(run.id, deps, { seeds: SEEDS });
  assert.equal(result.waitingOn, "outline");
  assert.equal(result.run.stage, "awaiting_outline_approval");
  assert.deepEqual(result.run.seeds, SEEDS, "seeds are persisted on the run");
  assert.equal(result.run.outline.sections.length, 1);

  approveRun(run.id, "outline", opts);
  result = await advanceRun(run.id, deps);
  assert.equal(result.waitingOn, "plan");
  assert.equal(result.run.stage, "awaiting_plan_approval");
  assert.ok(result.run.planHash);
  assert.ok(result.run.plan.steps.some((s) => s.credentialRef === "FIXTURE_PASSWORD"));

  approveRun(run.id, "plan", opts);
  result = await advanceRun(run.id, deps);
  assert.equal(result.waitingOn, "publish");
  assert.equal(result.run.stage, "awaiting_approval");
  assert.equal(fixture.lastDashboardUser(), "testuser", "the plan really executed against the fixture");
  assert.deepEqual(deps.fixtureResets, [run.id], "fixtures reset exactly once, before execution");
  assert.equal(result.run.credentialSteps.length, 1, "the credential step was typed and recorded for masking");
  assert.equal(result.run.credentialSteps[0].stepIndex, 2);
  assert.ok(result.run.narration, "narration recorded");
  assert.ok(result.run.assembly, "assembly recorded");
  assert.ok(result.run.assembly.outputPath.endsWith(".mp4"));
  assert.ok(fs.existsSync(result.run.assembly.outputPath), "the output mp4 exists");
  assert.ok(
    !JSON.stringify(getRun(run.id, opts)).includes("fixture-secret-value"),
    "the credential value never reaches the run record",
  );

  requestApproval(run.id, "publish", opts);
  approveRun(run.id, "publish", opts);
  result = await advanceRun(run.id, deps);
  assert.equal(result.done, true);
  assert.equal(result.run.stage, "published");

  const stages = getRun(run.id, opts).history.map((h) => h.stage);
  for (const expected of ["outline", "planned", "executed", "narrated", "assembled", "published"]) {
    assert.ok(stages.includes(expected), `history passes through "${expected}"`);
  }
});

test("advanceRun: advance while awaiting is a no-op", async () => {
  const deps = makeDeps();
  const run = triggerRun({ target: "Getting Started" }, { runsDir: deps.runsDir });

  const first = await advanceRun(run.id, deps, { seeds: SEEDS });
  assert.equal(first.waitingOn, "outline");
  const historyLength = getRun(run.id, { runsDir: deps.runsDir }).history.length;

  const second = await advanceRun(run.id, deps);
  assert.equal(second.waitingOn, "outline");
  const third = await advanceRun(run.id, deps, { seeds: SEEDS });
  assert.equal(third.waitingOn, "outline");

  assert.equal(getRun(run.id, { runsDir: deps.runsDir }).history.length, historyLength);
  assert.equal(deps.wayContext.calls.length, 1, "the outline stage ran once");
});

test("advanceRun: awaiting the plan gate is also a no-op", async () => {
  const deps = makeDeps();
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);
  updateRun(run.id, { stage: "awaiting_plan_approval" }, opts);
  const historyLength = getRun(run.id, opts).history.length;

  const result = await advanceRun(run.id, deps);
  assert.equal(result.waitingOn, "plan");
  assert.equal(getRun(run.id, opts).history.length, historyLength);
});

test("advanceRun: published run reports done", async () => {
  const runsDir = tempDir("waydocs-pipeline-runs-");
  const run = triggerRun({ target: "Getting Started" }, { runsDir });
  updateRun(run.id, { stage: "published" }, { runsDir });

  const result = await advanceRun(run.id, { runsDir });
  assert.equal(result.done, true);
  assert.equal(result.run.stage, "published");
});

test("advanceRun: empty outline blocks", async () => {
  const deps = makeDeps({ wayContext: fakeWayContext({ hit: false }) });
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);

  const result = await advanceRun(run.id, deps, { seeds: SEEDS });
  assert.equal(result.blocked, "outline_empty");
  assert.equal(result.waitingOn, undefined);

  const persisted = getRun(run.id, opts);
  assert.equal(persisted.stage, "blocked");
  assert.equal(persisted.failureReason, "outline_empty");
  assert.ok(
    !persisted.history.some((h) => h.stage === "awaiting_outline_approval"),
    "nobody is asked to approve an empty outline",
  );
});

test("advanceRun: rejected plan re-runs outline from stored seeds", async () => {
  const deps = makeDeps({
    planProvider: createFakePlanProvider([loginPlan("http://127.0.0.1:1")]),
  });
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);

  assert.equal((await advanceRun(run.id, deps, { seeds: SEEDS })).waitingOn, "outline");
  approveRun(run.id, "outline", opts);
  assert.equal((await advanceRun(run.id, deps)).waitingOn, "plan");
  rejectRun(run.id, "plan", opts);
  assert.equal(getRun(run.id, opts).stage, "planning");

  const result = await advanceRun(run.id, deps);
  assert.equal(result.waitingOn, "outline");
  assert.equal(deps.wayContext.calls.length, 2, "the outline stage ran again from the stored seeds");
});

test("advanceRun: changed run reports blocked and does not re-execute", async () => {
  const browserType = trackingBrowserType();
  const deps = makeDeps({ browserType });
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);
  updateRun(run.id, { status: "failed", stage: "changed", changed: { reason: "target_unresolved" } }, opts);
  const historyLength = getRun(run.id, opts).history.length;

  const result = await advanceRun(run.id, deps);
  assert.equal(result.blocked, "changed");
  assert.equal(browserType.launches.length, 0);
  assert.equal(deps.fixtureResets.length, 0);
  assert.equal(getRun(run.id, opts).history.length, historyLength);
});

test("advanceRun: an in-flight stage reports interrupted without writing", async () => {
  const browserType = trackingBrowserType();
  const deps = makeDeps({ browserType });
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);
  updateRun(run.id, { status: "running", stage: "executing" }, opts);
  const historyLength = getRun(run.id, opts).history.length;

  const result = await advanceRun(run.id, deps);
  assert.equal(result.blocked, "interrupted");
  assert.equal(result.run.stage, "executing");
  assert.equal(getRun(run.id, opts).history.length, historyLength);
  assert.equal(browserType.launches.length, 0);
  assert.equal(deps.fixtureResets.length, 0);

  updateRun(run.id, { stage: "some_future_stage" }, opts);
  assert.equal((await advanceRun(run.id, deps)).blocked, "interrupted");
});

test("advanceRun: a rejected publish re-runs the outline from stored seeds", async () => {
  const deps = makeDeps();
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);
  updateRun(run.id, { seeds: SEEDS, stage: "assembled" }, opts);
  requestApproval(run.id, "publish", opts);
  assert.equal((await advanceRun(run.id, deps)).waitingOn, "publish");
  rejectRun(run.id, "publish", opts);
  assert.equal(getRun(run.id, opts).stage, "planning");

  const result = await advanceRun(run.id, deps);
  assert.equal(result.waitingOn, "outline");
  assert.equal(deps.wayContext.calls.length, 1, "the outline stage ran from the stored seeds");
  assert.deepEqual(result.run.seeds, SEEDS);
});

test("advanceRun: blocked run reports its failureReason", async () => {
  const runsDir = tempDir("waydocs-pipeline-runs-");
  const run = triggerRun({ target: "Getting Started" }, { runsDir });
  updateRun(run.id, { status: "failed", stage: "blocked", failureReason: "planning_failed" }, { runsDir });

  const result = await advanceRun(run.id, { runsDir });
  assert.equal(result.blocked, "planning_failed");
});

test("advanceRun: seeds are required when the run has none", async () => {
  const deps = makeDeps();
  const run = triggerRun({ target: "Getting Started" }, { runsDir: deps.runsDir });

  await assert.rejects(() => advanceRun(run.id, deps), /seeds/);
  await assert.rejects(() => advanceRun(run.id, deps, { seeds: [] }), /seeds/);
  assert.equal(getRun(run.id, { runsDir: deps.runsDir }).stage, null, "a usage error records nothing");
  assert.equal(deps.wayContext.calls.length, 0);
});

test("advanceRun: an unknown run throws", async () => {
  const deps = makeDeps();
  await assert.rejects(() => advanceRun("no-such-run", deps), /no such run/);
});

test("advanceRun: planning without any language blocks with a clear reason", async () => {
  const deps = makeDeps({
    language: undefined,
    planProvider: createFakePlanProvider([loginPlan("http://127.0.0.1:1")]),
  });
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);

  await advanceRun(run.id, deps, { seeds: SEEDS });
  approveRun(run.id, "outline", opts);
  const result = await advanceRun(run.id, deps);

  assert.equal(result.blocked, "language_not_configured");
  assert.equal(deps.planProvider.calls.length, 0, "no LLM call without a language");
  assert.equal(getRun(run.id, opts).stage, "blocked");
});

test("advanceRun: run.language takes precedence over deps.language", async () => {
  const deps = makeDeps({
    language: "en",
    planProvider: createFakePlanProvider([loginPlan("http://127.0.0.1:1")]),
  });
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);
  updateRun(run.id, { language: "vi" }, opts);

  await advanceRun(run.id, deps, { seeds: SEEDS });
  approveRun(run.id, "outline", opts);
  const result = await advanceRun(run.id, deps);

  assert.equal(result.waitingOn, "plan");
  assert.equal(result.run.plan.language, "vi");
});

test("advanceRun: a planning failure returns blocked instead of throwing", async () => {
  const deps = makeDeps({ planProvider: createFakePlanProvider([{ refusal: "x" }]) });
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);

  await advanceRun(run.id, deps, { seeds: SEEDS });
  approveRun(run.id, "outline", opts);
  const result = await advanceRun(run.id, deps);

  assert.equal(result.blocked, "planning_failed");
  assert.equal(result.run.stage, "blocked");
});

test("advanceRun: a fixture reset failure blocks before any browser starts", async () => {
  const browserType = trackingBrowserType();
  const deps = makeDeps({
    browserType,
    planProvider: createFakePlanProvider([loginPlan("http://127.0.0.1:1")]),
    fixtureResetRunner: async () => {
      throw new Error("reset script exploded");
    },
  });
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);

  await advanceRun(run.id, deps, { seeds: SEEDS });
  approveRun(run.id, "outline", opts);
  await advanceRun(run.id, deps);
  approveRun(run.id, "plan", opts);
  const result = await advanceRun(run.id, deps);

  assert.equal(result.blocked, "fixture_reset_failed");
  assert.equal(browserType.launches.length, 0);
  assert.equal(getRun(run.id, opts).stage, "blocked");
});

test("advanceRun: a narration failure is recorded and returned as blocked", async () => {
  const deps = makeDeps({
    ttsProvider: {
      async synthesizeSpeech() {
        throw new Error("tts down");
      },
    },
  });
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);
  updateRun(run.id, { stage: "executed", plan: loginPlan("http://127.0.0.1:1") }, opts);

  const result = await advanceRun(run.id, deps);
  assert.equal(result.blocked, "narration_failed");
  const persisted = getRun(run.id, opts);
  assert.equal(persisted.stage, "blocked");
  assert.equal(persisted.status, "failed");
  assert.equal(persisted.lastFailure.message, "tts down");
});

// --- failedAtStage + retry (R18) ---------------------------------------------

test("advanceRun records failedAtStage for a failure the stage recorded itself", async () => {
  const deps = makeDeps({ planProvider: createFakePlanProvider([{ refusal: "x" }]) });
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);
  await advanceRun(run.id, deps, { seeds: SEEDS });
  approveRun(run.id, "outline", opts);
  await advanceRun(run.id, deps);
  assert.equal(getRun(run.id, opts).failedAtStage, "approved");
});

test("advanceRun records failedAtStage for outline_empty and narration failures", async () => {
  const empty = makeDeps({ wayContext: fakeWayContext({ hit: false }) });
  const a = triggerRun({ target: "Getting Started" }, { runsDir: empty.runsDir });
  await advanceRun(a.id, empty, { seeds: SEEDS });
  assert.equal(getRun(a.id, { runsDir: empty.runsDir }).failedAtStage, "outline");

  const deps = makeDeps({
    ttsProvider: {
      async synthesizeSpeech() {
        throw new Error("tts down");
      },
    },
  });
  const b = triggerRun({ target: "Getting Started" }, { runsDir: deps.runsDir });
  updateRun(b.id, { stage: "executed", plan: loginPlan("http://127.0.0.1:1") }, { runsDir: deps.runsDir });
  await advanceRun(b.id, deps);
  assert.equal(getRun(b.id, { runsDir: deps.runsDir }).failedAtStage, "executed");
});

test("retryRun after a planning failure re-enters \"approved\" and the next advance plans again", async () => {
  const deps = makeDeps({
    planProvider: createFakePlanProvider([{ refusal: "x" }, loginPlan("http://127.0.0.1:1")]),
  });
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);
  await advanceRun(run.id, deps, { seeds: SEEDS });
  approveRun(run.id, "outline", opts);
  assert.equal((await advanceRun(run.id, deps)).blocked, "planning_failed");

  const retried = retryRun(run.id, opts);
  assert.equal(retried.stage, "approved");
  assert.equal(retried.status, "pending");
  assert.equal(retried.failureReason, null);
  assert.equal(retried.retries.length, 1);
  assert.equal(retried.retries[0].fromStage, "blocked");
  assert.equal(retried.retries[0].toStage, "approved");
  assert.ok(retried.retries[0].at);

  const result = await advanceRun(run.id, deps);
  assert.equal(result.waitingOn, "plan");
  assert.equal(deps.planProvider.calls.length, 2, "the plan provider was called again");
  assert.equal(deps.wayContext.calls.length, 1, "the outline was not regenerated");
});

test("retryRun after a fixture reset failure re-enters \"plan_approved\" and the next advance resets and executes", async (t) => {
  const fixture = await startLoginFixtureServer();
  t.after(() => fixture.close());
  let resetCalls = 0;
  const deps = makeDeps({
    stagingBaseUrl: fixture.url,
    planProvider: createFakePlanProvider([loginPlan(fixture.url)]),
    fixtureResetRunner: async () => {
      resetCalls += 1;
      if (resetCalls === 1) throw new Error("reset script exploded");
    },
  });
  const opts = { runsDir: deps.runsDir };
  const run = triggerRun({ target: "Getting Started" }, opts);
  await advanceRun(run.id, deps, { seeds: SEEDS });
  approveRun(run.id, "outline", opts);
  await advanceRun(run.id, deps);
  approveRun(run.id, "plan", opts);
  assert.equal((await advanceRun(run.id, deps)).blocked, "fixture_reset_failed");
  assert.equal(getRun(run.id, opts).failedAtStage, "plan_approved");

  const retried = retryRun(run.id, opts);
  assert.equal(retried.stage, "plan_approved");

  const result = await advanceRun(run.id, deps);
  assert.equal(resetCalls, 2, "fixtures were reset again before executing");
  assert.equal(fixture.lastDashboardUser(), "testuser", "the plan executed after the retry");
  assert.equal(result.waitingOn, "publish");
});

function approvedPlanEntries(plan) {
  return [
    { gate: "outline", decision: "approved", by: null, at: new Date().toISOString() },
    { gate: "plan", decision: "approved", by: null, at: new Date().toISOString(), planHash: hashPlan(plan) },
  ];
}

test("retryRun on an interrupted \"executing\" run re-enters \"plan_approved\"", () => {
  const runsDir = tempDir("waydocs-pipeline-runs-");
  const plan = validateTutorialPlan(loginPlan("http://127.0.0.1:1"));
  const run = triggerRun({ target: "Getting Started" }, { runsDir });
  updateRun(run.id, { status: "running", stage: "executing", plan, approvals: approvedPlanEntries(plan) }, { runsDir });

  const retried = retryRun(run.id, { runsDir });
  assert.equal(retried.stage, "plan_approved");
  assert.equal(retried.status, "pending");
  assert.deepEqual(
    { fromStage: retried.retries[0].fromStage, toStage: retried.retries[0].toStage },
    { fromStage: "executing", toStage: "plan_approved" },
  );
});

test("retryRun refuses a \"changed\" run and points at replan", () => {
  const runsDir = tempDir("waydocs-pipeline-runs-");
  const run = triggerRun({ target: "Getting Started" }, { runsDir });
  updateRun(run.id, { status: "failed", stage: "changed", changed: { reason: "target_unresolved" } }, { runsDir });
  const before = getRun(run.id, { runsDir });

  assert.throws(() => retryRun(run.id, { runsDir }), /replan/);
  assert.deepEqual(getRun(run.id, { runsDir }), before, "a refused retry writes nothing");
});

test("retryRun refuses a run that has not failed, an unknown failedAtStage, and an unknown run", () => {
  const runsDir = tempDir("waydocs-pipeline-runs-");
  const waiting = triggerRun({ target: "Getting Started" }, { runsDir });
  updateRun(waiting.id, { stage: "awaiting_plan_approval" }, { runsDir });
  assert.throws(() => retryRun(waiting.id, { runsDir }), /cannot be retried/);

  const odd = triggerRun({ target: "Getting Started" }, { runsDir });
  updateRun(odd.id, { status: "failed", stage: "blocked", failedAtStage: "teleporting" }, { runsDir });
  assert.throws(() => retryRun(odd.id, { runsDir }), /teleporting/);

  assert.throws(() => retryRun("no-such-run", { runsDir }), /no such run/);
});

test("retryRun falls back to \"planning\" when the plan approval was rejected", () => {
  const runsDir = tempDir("waydocs-pipeline-runs-");
  const plan = validateTutorialPlan(loginPlan("http://127.0.0.1:1"));
  const run = triggerRun({ target: "Getting Started" }, { runsDir });
  const approvals = [
    ...approvedPlanEntries(plan),
    { gate: "plan", decision: "rejected", by: null, reason: "no", at: new Date().toISOString() },
  ];
  updateRun(
    run.id,
    { status: "failed", stage: "blocked", failureReason: "fixture_reset_failed", failedAtStage: "plan_approved", plan, approvals },
    { runsDir },
  );

  const retried = retryRun(run.id, { runsDir });
  assert.equal(retried.stage, "planning");
  assert.equal(retried.retries[0].toStage, "planning");
});

test("retryRun falls back to \"planning\" when the outline was never approved", () => {
  const runsDir = tempDir("waydocs-pipeline-runs-");
  const run = triggerRun({ target: "Getting Started" }, { runsDir });
  updateRun(run.id, { status: "failed", stage: "blocked", failedAtStage: "approved" }, { runsDir });
  assert.equal(retryRun(run.id, { runsDir }).stage, "planning");
});

// --- deps ------------------------------------------------------------------

test("parseCredentialRefs: unset or empty means no refs", () => {
  assert.deepEqual(parseCredentialRefs(undefined), []);
  assert.deepEqual(parseCredentialRefs(""), []);
  assert.deepEqual(parseCredentialRefs("   "), []);
});

test("parseCredentialRefs: parses refs and their allowed targets", () => {
  assert.deepEqual(parseCredentialRefs("ADMIN_PASSWORD=Password|Admin password, API_TOKEN = Token "), [
    { ref: "ADMIN_PASSWORD", allowedTargets: ["Password", "Admin password"] },
    { ref: "API_TOKEN", allowedTargets: ["Token"] },
  ]);
});

test("parseCredentialRefs: a ref with no targets is a config error", () => {
  assert.throws(() => parseCredentialRefs("ADMIN_PASSWORD"), /entry 1 is missing '='/);
  assert.throws(() => parseCredentialRefs("ADMIN_PASSWORD="), /no allowed targets/);
  assert.throws(() => parseCredentialRefs("ADMIN_PASSWORD= | "), /no allowed targets/);
});

test("parseCredentialRefs: rejects an invalid or duplicate ref name", () => {
  assert.throws(() => parseCredentialRefs("lower_case=Password"), /WAYDOCS_AI_CREDENTIAL_REFS/);
  assert.throws(() => parseCredentialRefs("=Password"), /WAYDOCS_AI_CREDENTIAL_REFS/);
  assert.throws(() => parseCredentialRefs("A=Password,A=Other"), /duplicate/);
});

test("parseCredentialRefs: error positions count empty entries too", () => {
  assert.throws(() => parseCredentialRefs("A=Password,,B"), /entry 3 is missing '='/);
  assert.throws(() => parseCredentialRefs(" , A=Password, ,lower=X"), /entry 4 has an invalid ref name/);
});

function fakeFactories() {
  const created = [];
  let closed = 0;
  return {
    created,
    closedCount: () => closed,
    createWayContextClient: async (opts) => {
      created.push(opts);
      return {
        findUiElement: async () => ({ enabled: true, candidates: [] }),
        getUiContext: async () => null,
        close: async () => {
          closed += 1;
          throw new Error("close failed");
        },
      };
    },
    createPlanProvider: ({ model }) => ({ model, proposePlan: async () => ({ invalid: "unused" }) }),
  };
}

const BASE_ENV = {
  WAYDOCS_AI_WAYCONTEXT_PROJECT: "demo-project",
  WAYDOCS_AI_STAGING_BASE_URL: "https://staging.example.com",
  WAYDOCS_AI_STAGING_ALLOWLIST: "staging.example.com",
  WAYDOCS_AI_FIXTURE_RESET_CMD: "true",
};

test("createPipelineDeps: names every missing required variable, never a value", async () => {
  const factories = fakeFactories();
  await assert.rejects(
    () => createPipelineDeps({ WAYDOCS_AI_CREDENTIAL_REFS: "SECRET_LOOKING_VALUE_123=Password" }, factories),
    (err) => {
      assert.match(err.message, /WAYDOCS_AI_WAYCONTEXT_PROJECT/);
      assert.match(err.message, /WAYDOCS_AI_STAGING_BASE_URL/);
      assert.match(err.message, /WAYDOCS_AI_FIXTURE_RESET_CMD/);
      assert.ok(!err.message.includes("SECRET_LOOKING_VALUE_123"));
      return true;
    },
  );
  assert.equal(factories.created.length, 0, "no WayContext connection before config is valid");
});

test("createPipelineDeps: OPENAI_API_KEY is required only for the openai TTS provider", async () => {
  const factories = fakeFactories();
  await assert.rejects(
    () => createPipelineDeps({ ...BASE_ENV, WAYDOCS_AI_TTS_PROVIDER: "openai" }, factories),
    /OPENAI_API_KEY/,
  );
  await assert.rejects(
    () => createPipelineDeps({ ...BASE_ENV, WAYDOCS_AI_TTS_PROVIDER: "carrier-pigeon" }, factories),
    (err) => {
      assert.match(err.message, /WAYDOCS_AI_TTS_PROVIDER/);
      assert.ok(!err.message.includes("carrier-pigeon"));
      return true;
    },
  );
  const deps = await createPipelineDeps(
    { ...BASE_ENV, WAYDOCS_AI_TTS_PROVIDER: "openai", OPENAI_API_KEY: "sk-test-not-real" },
    factories,
  );
  assert.equal(typeof deps.ttsProvider.synthesizeSpeech, "function");
  await deps.close();
});

test("createPipelineDeps: invalid values fail fast without echoing them", async () => {
  const factories = fakeFactories();
  await assert.rejects(
    () => createPipelineDeps({ ...BASE_ENV, WAYDOCS_AI_STAGING_BASE_URL: "ftp://hidden-host" }, factories),
    (err) => {
      assert.match(err.message, /WAYDOCS_AI_STAGING_BASE_URL/);
      assert.ok(!err.message.includes("hidden-host"));
      return true;
    },
  );
  await assert.rejects(
    () => createPipelineDeps({ ...BASE_ENV, WAYDOCS_AI_CREDENTIAL_REFS: "ADMIN_PASSWORD" }, factories),
    /WAYDOCS_AI_CREDENTIAL_REFS/,
  );
  assert.equal(factories.created.length, 0);
});

test("createPipelineDeps: an empty staging allowlist fails fast before connecting", async () => {
  const factories = fakeFactories();
  for (const allowlist of [undefined, "", " , "]) {
    const env = { ...BASE_ENV, WAYDOCS_AI_STAGING_ALLOWLIST: allowlist };
    if (allowlist === undefined) delete env.WAYDOCS_AI_STAGING_ALLOWLIST;
    await assert.rejects(
      () => createPipelineDeps(env, factories),
      (err) => {
        assert.equal(err.name, "PipelineConfigError");
        assert.match(err.message, /WAYDOCS_AI_STAGING_ALLOWLIST/);
        return true;
      },
    );
  }
  assert.equal(factories.created.length, 0, "no WayContext connection without an allowlist");
});

test("createPipelineDeps: builds deps from env and close() swallows close errors", async () => {
  const factories = fakeFactories();
  const deps = await createPipelineDeps(
    {
      ...BASE_ENV,
      WAYDOCS_AI_WAYCONTEXT_CMD: "/opt/bin/waycontext-mcp",
      WAYDOCS_AI_CREDENTIAL_REFS: "ADMIN_PASSWORD=Password",
      WAYDOCS_AI_STAGING_ALLOWLIST: "staging.example.com, other.example.com",
      WAYDOCS_AI_LANGUAGE: "vi",
      WAYDOCS_AI_PLANNER_MODEL: "claude-test-model",
      WAYDOCS_AI_RUNS_DIR: " /tmp/runs ",
      WAYDOCS_AI_MEDIA_DIR: "/tmp/media\n",
      WAYDOCS_AI_CREDENTIAL_ADMIN_PASSWORD: "pw",
    },
    factories,
  );

  assert.deepEqual(factories.created, [{ project: "demo-project", command: "/opt/bin/waycontext-mcp", args: [] }]);
  assert.equal(deps.stagingBaseUrl, "https://staging.example.com");
  assert.deepEqual(deps.credentialRefs, [{ ref: "ADMIN_PASSWORD", allowedTargets: ["Password"] }]);
  assert.deepEqual(deps.allowlist, ["staging.example.com", "other.example.com"]);
  assert.equal(deps.language, "vi");
  assert.equal(deps.planProvider.model, "claude-test-model");
  assert.equal(deps.runsDir, "/tmp/runs");
  assert.equal(deps.mediaDir, "/tmp/media");
  assert.equal(deps.credentialStore.get("ADMIN_PASSWORD"), "pw");
  assert.equal(typeof deps.ttsProvider.synthesizeSpeech, "function");

  await assert.doesNotReject(() => deps.close());
  assert.equal(factories.closedCount(), 1);
});

test("createPipelineDeps: defaults the WayContext command and leaves language unset", async () => {
  const factories = fakeFactories();
  const deps = await createPipelineDeps({ ...BASE_ENV }, factories);
  assert.equal(factories.created[0].command, "waycontext-mcp");
  assert.deepEqual(factories.created[0].args, []);
  assert.equal(deps.language, undefined);
  assert.deepEqual(deps.credentialRefs, []);
  assert.equal(typeof deps.fixtureResetRunner, "function", "the reset command is wired as a runner");
  await deps.close();
});

test("createPipelineDeps: WAYDOCS_AI_FIXTURE_RESET_CMD is required unless a runner is supplied", async () => {
  const factories = fakeFactories();
  const env = { ...BASE_ENV };
  delete env.WAYDOCS_AI_FIXTURE_RESET_CMD;
  await assert.rejects(
    () => createPipelineDeps(env, factories),
    (err) => {
      assert.equal(err.name, "PipelineConfigError");
      assert.match(err.message, /WAYDOCS_AI_FIXTURE_RESET_CMD/);
      return true;
    },
  );
  assert.equal(factories.created.length, 0, "no WayContext connection without a reset command");

  const runner = async () => {};
  const deps = await createPipelineDeps(env, { ...factories, fixtureResetRunner: runner });
  assert.equal(deps.fixtureResetRunner, runner);
  await deps.close();
});

test("createPipelineDeps: the staging base URL host must be on the allowlist", async () => {
  const factories = fakeFactories();
  await assert.rejects(
    () =>
      createPipelineDeps(
        { ...BASE_ENV, WAYDOCS_AI_STAGING_BASE_URL: "https://prod-secret-host.example.com" },
        factories,
      ),
    (err) => {
      assert.equal(err.name, "PipelineConfigError");
      assert.match(err.message, /WAYDOCS_AI_STAGING_BASE_URL/);
      assert.match(err.message, /WAYDOCS_AI_STAGING_ALLOWLIST/);
      assert.ok(!err.message.includes("prod-secret-host"));
      assert.ok(!err.message.includes("staging.example.com"));
      return true;
    },
  );
  assert.equal(factories.created.length, 0);

  const wildcard = await createPipelineDeps(
    { ...BASE_ENV, WAYDOCS_AI_STAGING_BASE_URL: "https://a.staging.example.com", WAYDOCS_AI_STAGING_ALLOWLIST: "*.staging.example.com" },
    factories,
  );
  assert.equal(wildcard.stagingBaseUrl, "https://a.staging.example.com");
  await wildcard.close();
});

test("createPipelineDeps: WAYDOCS_AI_WAYCONTEXT_ARGS is split on whitespace", async () => {
  const factories = fakeFactories();
  const deps = await createPipelineDeps(
    { ...BASE_ENV, WAYDOCS_AI_WAYCONTEXT_CMD: "node", WAYDOCS_AI_WAYCONTEXT_ARGS: "  /srv/stub.js   --flag " },
    factories,
  );
  assert.deepEqual(factories.created[0], { project: "demo-project", command: "node", args: ["/srv/stub.js", "--flag"] });
  await deps.close();
});

test("parseTtsVoices: parses LANG=VOICE entries and rejects malformed ones without echoing values", () => {
  assert.deepEqual(parseTtsVoices(undefined), {});
  assert.deepEqual(parseTtsVoices(" "), {});
  assert.deepEqual(parseTtsVoices("vi=nova, en = alloy ,"), { vi: "nova", en: "alloy" });
  for (const bad of ["vi", "vi=", "=nova", "vi=nova,en", "vi=nova,vi=alloy"]) {
    assert.throws(
      () => parseTtsVoices(bad),
      (err) => {
        assert.equal(err.name, "PipelineConfigError", bad);
        assert.match(err.message, /WAYDOCS_AI_TTS_VOICES/);
        assert.ok(!err.message.includes("nova") && !err.message.includes("alloy"), bad);
        return true;
      },
    );
  }
});

test("createPipelineDeps: wires the OpenAI TTS model, default voice and per-language voices", async () => {
  const factories = fakeFactories();
  const ttsCalls = [];
  const createOpenAiTtsProvider = (opts) => {
    ttsCalls.push(opts);
    return { synthesizeSpeech: async () => ({}) };
  };
  const deps = await createPipelineDeps(
    {
      ...BASE_ENV,
      WAYDOCS_AI_TTS_PROVIDER: "openai",
      OPENAI_API_KEY: "sk-test-not-real",
      WAYDOCS_AI_TTS_MODEL: "tts-test-model",
      WAYDOCS_AI_TTS_VOICE: "echo",
      WAYDOCS_AI_TTS_VOICES: "vi=nova,en=alloy",
    },
    { ...factories, createOpenAiTtsProvider },
  );
  assert.deepEqual(ttsCalls, [
    {
      apiKey: "sk-test-not-real",
      model: "tts-test-model",
      defaultVoice: "echo",
      voicesByLanguage: { vi: "nova", en: "alloy" },
    },
  ]);
  await deps.close();

  ttsCalls.length = 0;
  const defaults = await createPipelineDeps(
    { ...BASE_ENV, WAYDOCS_AI_TTS_PROVIDER: "openai", OPENAI_API_KEY: "sk-test-not-real" },
    { ...factories, createOpenAiTtsProvider },
  );
  assert.deepEqual(ttsCalls, [{ apiKey: "sk-test-not-real", voicesByLanguage: {} }], "unset vars keep provider defaults");
  await defaults.close();

  await assert.rejects(
    () =>
      createPipelineDeps(
        { ...BASE_ENV, WAYDOCS_AI_TTS_PROVIDER: "openai", OPENAI_API_KEY: "sk-test-not-real", WAYDOCS_AI_TTS_VOICES: "vi" },
        { ...factories, createOpenAiTtsProvider },
      ),
    /WAYDOCS_AI_TTS_VOICES/,
  );
});
