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
import { createPipelineDeps, parseCredentialRefs } from "../src/orchestrator/deps.js";
import { startLoginFixtureServer } from "./fixtures/loginFixtureServer.js";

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

test("advanceRun: happy path stops at each gate in order", async (t) => {
  const fixture = await startLoginFixtureServer();
  t.after(() => fixture.close());

  const deps = makeDeps({
    stagingBaseUrl: fixture.url,
    planProvider: createFakePlanProvider([loginPlan(fixture.url)]),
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

  approveRun(run.id, "plan", opts);
  result = await advanceRun(run.id, deps);
  assert.equal(result.waitingOn, "publish");
  assert.equal(result.run.stage, "awaiting_approval");
  assert.equal(fixture.lastDashboardUser(), "testuser", "the plan really executed against the fixture");
  assert.deepEqual(deps.fixtureResets, [run.id], "fixtures reset exactly once, before execution");
  assert.ok(result.run.narration, "narration recorded");
  assert.ok(result.run.assembly, "assembly recorded");
  assert.ok(result.run.assembly.outputPath.endsWith(".mp4"));
  assert.ok(fs.existsSync(result.run.assembly.outputPath), "the output mp4 exists");

  const stages = getRun(run.id, opts).history.map((h) => h.stage);
  for (const expected of ["outline", "planned", "executed", "narrated", "assembled"]) {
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
};

test("createPipelineDeps: names every missing required variable, never a value", async () => {
  const factories = fakeFactories();
  await assert.rejects(
    () => createPipelineDeps({ WAYDOCS_AI_CREDENTIAL_REFS: "SECRET_LOOKING_VALUE_123=Password" }, factories),
    (err) => {
      assert.match(err.message, /WAYDOCS_AI_WAYCONTEXT_PROJECT/);
      assert.match(err.message, /WAYDOCS_AI_STAGING_BASE_URL/);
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

  assert.deepEqual(factories.created, [{ project: "demo-project", command: "/opt/bin/waycontext-mcp" }]);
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
  assert.equal(deps.language, undefined);
  assert.deepEqual(deps.credentialRefs, []);
  assert.equal(deps.fixtureResetRunner, undefined);
  await deps.close();
});
