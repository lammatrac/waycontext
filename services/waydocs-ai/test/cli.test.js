import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "src", "cli.js");

function runCli(args, runsDir) {
  return execFileSync("node", [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, WAYDOCS_AI_RUNS_DIR: runsDir },
  });
}

function tmpRunsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "waydocs-ai-cli-test-"));
}

test("`run` triggers a run and prints it as JSON with a status of pending", () => {
  const runsDir = tmpRunsDir();

  const out = runCli(["run", "Publishing a new post", "--requested-by", "trac"], runsDir);
  const run = JSON.parse(out);

  assert.equal(run.target, "Publishing a new post");
  assert.equal(run.status, "pending");
  assert.equal(run.trigger.requestedBy, "trac");
});

test("`status` reads back a run created by a separate `run` invocation", () => {
  const runsDir = tmpRunsDir();
  const created = JSON.parse(runCli(["run", "Deleting a post"], runsDir));

  const out = runCli(["status", created.id], runsDir);
  const found = JSON.parse(out);

  assert.deepEqual(found, created);
});

test("`status` exits non-zero for an unknown run id", () => {
  const runsDir = tmpRunsDir();
  assert.throws(() => runCli(["status", "does-not-exist"], runsDir));
});

test("`list` prints every run created so far", () => {
  const runsDir = tmpRunsDir();
  runCli(["run", "A"], runsDir);
  runCli(["run", "B"], runsDir);

  const out = runCli(["list"], runsDir);
  const runs = JSON.parse(out);

  assert.equal(runs.length, 2);
  assert.deepEqual(new Set(runs.map((r) => r.target)), new Set(["A", "B"]));
});

test("`run` with no target exits non-zero", () => {
  const runsDir = tmpRunsDir();
  assert.throws(() => runCli(["run"], runsDir));
});
