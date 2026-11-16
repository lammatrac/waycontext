import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { triggerRun, updateRun, getRun } from "../src/orchestrator/runStore.js";
import { hashPlan } from "../src/tutorial/planHash.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "src", "cli.js");

function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith("WAYDOCS_AI_") || k === "OPENAI_API_KEY" || k === "ANTHROPIC_API_KEY") delete env[k];
  }
  return env;
}

// Env-free on purpose: none of the pipeline vars are set, so any test that
// reaches createPipelineDeps would fail with a config error.
function cli(args, runsDir, extraEnv = {}) {
  const env = { ...cleanEnv(), WAYDOCS_AI_RUNS_DIR: runsDir, ...extraEnv };
  const r = spawnSync("node", [CLI, ...args], { encoding: "utf8", env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "waydocs-ai-cli-pipeline-test-"));
}

const plan = () => ({
  title: "t",
  language: "en",
  schemaVersion: 1,
  steps: [{ action: "goto", url: "http://127.0.0.1/a" }],
});

test("`run --advance` without --seeds exits 1 naming --seeds", () => {
  const runsDir = tmpDir();
  const r = cli(["run", "Target", "--advance"], runsDir);
  assert.equal(r.code, 1);
  assert.match(r.err, /--seeds/);
});

test("`run --seeds` with a missing or malformed or empty seeds file exits 1", () => {
  const runsDir = tmpDir();
  const bad = path.join(runsDir, "bad.json");
  fs.writeFileSync(bad, "{nope");
  const empty = path.join(runsDir, "empty.json");
  fs.writeFileSync(empty, "[]");
  for (const f of [path.join(runsDir, "missing.json"), bad, empty]) {
    const r = cli(["run", "Target", "--seeds", f], runsDir);
    assert.equal(r.code, 1, f);
    assert.match(r.err, /seeds/i);
  }
});

test("`run --seeds --language` stores seeds and language without advancing", () => {
  const runsDir = tmpDir();
  const f = path.join(runsDir, "seeds.json");
  fs.writeFileSync(f, JSON.stringify([{ id: "s1" }]));
  const r = cli(["run", "Target", "--seeds", f, "--language", "vi"], runsDir);
  assert.equal(r.code, 0, r.err);
  const run = JSON.parse(r.out);
  assert.deepEqual(run.seeds, [{ id: "s1" }]);
  assert.equal(run.language, "vi");
});

test("`show-plan` exits 1 for a run without a plan or a missing run", () => {
  const runsDir = tmpDir();
  const created = triggerRun({ target: "No plan" }, { runsDir });
  assert.equal(cli(["show-plan", created.id], runsDir).code, 1);
  assert.equal(cli(["show-plan", "nope"], runsDir).code, 1);
  assert.equal(cli(["show-plan"], runsDir).code, 1);
});

test("`show-plan` prints id, planHash and plan", () => {
  const runsDir = tmpDir();
  const created = triggerRun({ target: "Has plan" }, { runsDir });
  updateRun(created.id, { plan: plan(), planHash: hashPlan(plan()) }, { runsDir });
  const r = cli(["show-plan", created.id], runsDir);
  assert.equal(r.code, 0, r.err);
  const out = JSON.parse(r.out);
  assert.equal(out.id, created.id);
  assert.equal(out.planHash, hashPlan(plan()));
  assert.deepEqual(out.plan, plan());
});

test("`request-approval` and `approve` accept the plan gate", () => {
  const runsDir = tmpDir();
  const created = triggerRun({ target: "Plan gate" }, { runsDir });
  updateRun(created.id, { plan: plan(), planHash: hashPlan(plan()), stage: "planned" }, { runsDir });
  const req = cli(["request-approval", created.id, "--gate", "plan"], runsDir);
  assert.equal(req.code, 0, req.err);
  assert.equal(JSON.parse(req.out).stage, "awaiting_plan_approval");
  const ok = cli(["approve", created.id, "--gate", "plan"], runsDir);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(JSON.parse(ok.out).stage, "plan_approved");
});

test("`advance` on a blocked run exits 2 and prints failureReason, without deps", () => {
  const runsDir = tmpDir();
  const created = triggerRun({ target: "Blocked" }, { runsDir });
  updateRun(created.id, { stage: "blocked", status: "failed", failureReason: "planning_failed" }, { runsDir });
  const r = cli(["advance", created.id], runsDir);
  assert.equal(r.code, 2);
  const out = JSON.parse(r.out);
  assert.equal(out.stage, "blocked");
  assert.equal(out.blocked, "planning_failed");
  assert.equal(out.failureReason, "planning_failed");
});

test("`advance` on awaiting and published runs exits 0 without deps", () => {
  const runsDir = tmpDir();
  const a = triggerRun({ target: "Awaiting" }, { runsDir });
  updateRun(a.id, { stage: "awaiting_plan_approval" }, { runsDir });
  const ra = cli(["advance", a.id], runsDir);
  assert.equal(ra.code, 0, ra.err);
  assert.deepEqual(JSON.parse(ra.out), { id: a.id, stage: "awaiting_plan_approval", waitingOn: "plan" });

  const p = triggerRun({ target: "Published" }, { runsDir });
  updateRun(p.id, { stage: "published" }, { runsDir });
  const rp = cli(["advance", p.id], runsDir);
  assert.equal(rp.code, 0, rp.err);
  assert.deepEqual(JSON.parse(rp.out), { id: p.id, stage: "published", done: true });
});

test("`advance` on a missing run or without an id exits 1", () => {
  const runsDir = tmpDir();
  assert.equal(cli(["advance", "nope"], runsDir).code, 1);
  assert.equal(cli(["advance"], runsDir).code, 1);
});

test("`advance` on a resumable run without pipeline config exits 1 naming no values", () => {
  const runsDir = tmpDir();
  const created = triggerRun({ target: "Needs deps" }, { runsDir });
  const r = spawnSync("node", [CLI, "advance", created.id], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, WAYDOCS_AI_RUNS_DIR: runsDir },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /WAYDOCS_AI_WAYCONTEXT_PROJECT/);
  assert.equal(getRun(created.id, { runsDir }).stage, null);
});

test("`help` lists the new commands and the plan gate", () => {
  const r = cli(["help"], tmpDir());
  for (const s of ["advance", "show-plan", "--advance", "outline|plan|publish", "retry <runId>"]) {
    assert.ok(r.out.includes(s), s);
  }
});

test("bare --reason on reject exits 1 and leaves the run unchanged", () => {
  const runsDir = tmpDir();
  const created = triggerRun({ target: "Bare reason" }, { runsDir });
  updateRun(created.id, { plan: plan(), planHash: hashPlan(plan()), stage: "awaiting_plan_approval" }, { runsDir });
  const before = getRun(created.id, { runsDir });
  const r = cli(["reject", created.id, "--gate", "plan", "--reason"], runsDir);
  assert.equal(r.code, 1);
  assert.match(r.err, /--reason requires a value/);
  assert.deepEqual(getRun(created.id, { runsDir }), before);
});

test("bare --gate exits 1", () => {
  const runsDir = tmpDir();
  const created = triggerRun({ target: "Bare gate" }, { runsDir });
  const r = cli(["approve", created.id, "--gate"], runsDir);
  assert.equal(r.code, 1);
  assert.match(r.err, /--gate requires a value/);
});

test("`reject --gate plan` returns the run to planning", () => {
  const runsDir = tmpDir();
  const created = triggerRun({ target: "Reject plan" }, { runsDir });
  updateRun(created.id, { plan: plan(), planHash: hashPlan(plan()), stage: "awaiting_plan_approval" }, { runsDir });
  const r = cli(["reject", created.id, "--gate", "plan", "--reason", "too long"], runsDir);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).stage, "planning");
});

test("`run --advance Target --seeds f` keeps Target positional (fails on config, not on target)", () => {
  const runsDir = tmpDir();
  const f = path.join(runsDir, "seeds.json");
  fs.writeFileSync(f, JSON.stringify([{ id: "s1" }]));
  const r = cli(["run", "--advance", "Target", "--seeds", f], runsDir);
  assert.equal(r.code, 1);
  assert.match(r.err, /WAYDOCS_AI_WAYCONTEXT_PROJECT/);
  assert.doesNotMatch(r.err, /target/i);
});

test("`run --language` without --seeds still stores the language", () => {
  const runsDir = tmpDir();
  const r = cli(["run", "Target", "--language", "vi"], runsDir);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).language, "vi");
});

test("config error names the missing variable and never echoes other env values", () => {
  const runsDir = tmpDir();
  const created = triggerRun({ target: "Sentinel" }, { runsDir });
  const r = cli(["advance", created.id], runsDir, {
    WAYDOCS_AI_TTS_PROVIDER: "openai",
    OPENAI_API_KEY: "sentinel-xyz",
  });
  assert.equal(r.code, 1);
  assert.match(r.err, /WAYDOCS_AI_WAYCONTEXT_PROJECT/);
  assert.ok(!r.err.includes("sentinel-xyz"));
  assert.ok(!r.out.includes("sentinel-xyz"));
});

function runFiles(runsDir) {
  return fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((f) => f.endsWith(".json")) : [];
}

test("`run --advance` with required env missing exits 1 and creates no run", () => {
  const runsDir = path.join(tmpDir(), "runs");
  const seedsFile = path.join(path.dirname(runsDir), "seeds.json");
  fs.writeFileSync(seedsFile, JSON.stringify([{ id: "s1" }]));
  const r = cli(["run", "X", "--seeds", seedsFile, "--advance"], runsDir);
  assert.equal(r.code, 1);
  assert.match(r.err, /WAYDOCS_AI_WAYCONTEXT_PROJECT/);
  assert.deepEqual(runFiles(runsDir), [], "no orphan run is created on a config error");
});

test("`run --language` shorter than 2 characters exits 1 and creates no run", () => {
  const runsDir = path.join(tmpDir(), "runs");
  for (const language of ["x", " v "]) {
    const r = cli(["run", "Target", "--language", language], runsDir);
    assert.equal(r.code, 1, language);
    assert.match(r.err, /--language/);
  }
  assert.deepEqual(runFiles(runsDir), []);
});

test("`advance` on an in-flight run reports interrupted, exit 2, without deps", () => {
  const runsDir = tmpDir();
  const created = triggerRun({ target: "Crashed" }, { runsDir });
  updateRun(created.id, { status: "running", stage: "executing" }, { runsDir });
  const r = cli(["advance", created.id], runsDir);
  assert.equal(r.code, 2, r.err);
  assert.deepEqual(JSON.parse(r.out), { id: created.id, stage: "executing", blocked: "interrupted" });
});

test("`retry` moves a blocked run back to its re-entry stage", () => {
  const runsDir = tmpDir();
  const created = triggerRun({ target: "Retry me" }, { runsDir });
  updateRun(
    created.id,
    {
      status: "failed",
      stage: "blocked",
      failureReason: "planning_failed",
      failedAtStage: "approved",
      approvals: [{ gate: "outline", decision: "approved", by: null, at: new Date().toISOString() }],
    },
    { runsDir },
  );
  const r = cli(["retry", created.id], runsDir);
  assert.equal(r.code, 0, r.err);
  const out = JSON.parse(r.out);
  assert.equal(out.stage, "approved");
  assert.equal(out.status, "pending");
  assert.equal(out.failureReason, null);
  assert.equal(getRun(created.id, { runsDir }).retries.length, 1);
});

test("`retry` refuses a changed run (exit 1, points at replan), a missing run and a missing id", () => {
  const runsDir = tmpDir();
  const created = triggerRun({ target: "Changed" }, { runsDir });
  updateRun(created.id, { status: "failed", stage: "changed", changed: { reason: "target_unresolved" } }, { runsDir });
  const r = cli(["retry", created.id], runsDir);
  assert.equal(r.code, 1);
  assert.match(r.err, /replan/);
  assert.equal(getRun(created.id, { runsDir }).stage, "changed");
  assert.equal(cli(["retry", "nope"], runsDir).code, 1);
  assert.equal(cli(["retry"], runsDir).code, 1);
});
