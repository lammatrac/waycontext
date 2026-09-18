import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { updateRun } from "../src/orchestrator/runStore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "src", "cli.js");

function runCli(args, runsDir) {
  return execFileSync("node", [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, WAYDOCS_AI_RUNS_DIR: runsDir },
  });
}

function tmpRunsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "waydocs-ai-cli-approval-test-"));
}

test("`request-approval` opens the outline gate on a run whose outline is ready", () => {
  const runsDir = tmpRunsDir();
  const created = JSON.parse(runCli(["run", "Deleting a post"], runsDir));
  updateRun(created.id, { stage: "outline" }, { runsDir });

  const out = runCli(["request-approval", created.id, "--gate", "outline"], runsDir);
  const run = JSON.parse(out);

  assert.equal(run.stage, "awaiting_outline_approval");
});

test("`approve` moves an awaiting outline-gate run to stage \"approved\"", () => {
  const runsDir = tmpRunsDir();
  const created = JSON.parse(runCli(["run", "Deleting a post"], runsDir));
  updateRun(created.id, { stage: "outline" }, { runsDir });
  runCli(["request-approval", created.id, "--gate", "outline"], runsDir);

  const out = runCli(["approve", created.id, "--gate", "outline", "--approved-by", "trac"], runsDir);
  const run = JSON.parse(out);

  assert.equal(run.stage, "approved");
  assert.equal(run.approvals[0].by, "trac");
});

test("`reject` moves an awaiting publish-gate run back to \"planning\"", () => {
  const runsDir = tmpRunsDir();
  const created = JSON.parse(runCli(["run", "Deleting a post"], runsDir));
  updateRun(created.id, { stage: "assembled" }, { runsDir });
  runCli(["request-approval", created.id, "--gate", "publish"], runsDir);

  const out = runCli(["reject", created.id, "--gate", "publish", "--reason", "not good enough"], runsDir);
  const run = JSON.parse(out);

  assert.equal(run.stage, "planning");
  assert.equal(run.approvals[0].reason, "not good enough");
});

test("`approve` exits non-zero and prints an error for a run not awaiting approval", () => {
  const runsDir = tmpRunsDir();
  const created = JSON.parse(runCli(["run", "Deleting a post"], runsDir));

  assert.throws(() => runCli(["approve", created.id, "--gate", "outline"], runsDir));
});

test("`approve` without --gate exits non-zero", () => {
  const runsDir = tmpRunsDir();
  const created = JSON.parse(runCli(["run", "Deleting a post"], runsDir));

  assert.throws(() => runCli(["approve", created.id], runsDir));
});
