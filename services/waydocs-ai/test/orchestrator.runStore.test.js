import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { triggerRun, getRun, listRuns, updateRun } from "../src/orchestrator/runStore.js";

function tmpRunsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "waydocs-ai-runstore-test-"));
}

test("triggerRun creates a pending run with an id and persists it", () => {
  const runsDir = tmpRunsDir();
  const run = triggerRun({ target: "Publishing a new post", requestedBy: "trac" }, { runsDir });

  assert.equal(typeof run.id, "string");
  assert.ok(run.id.length > 0);
  assert.equal(run.target, "Publishing a new post");
  assert.equal(run.status, "pending");
  assert.equal(run.stage, null);
  assert.deepEqual(run.trigger, { type: "operator", requestedBy: "trac" });
  assert.equal(typeof run.createdAt, "string");
  assert.equal(run.createdAt, run.updatedAt);
  assert.equal(run.history.length, 1);
  assert.equal(run.history[0].status, "pending");
});

test("triggerRun requires a non-empty target", () => {
  const runsDir = tmpRunsDir();
  assert.throws(() => triggerRun({ target: "" }, { runsDir }), /target/i);
  assert.throws(() => triggerRun({}, { runsDir }), /target/i);
});

test("getRun reads back a run created by a separate triggerRun call", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Deleting a post" }, { runsDir });

  const found = getRun(created.id, { runsDir });

  assert.deepEqual(found, created);
});

test("getRun returns null for an unknown id", () => {
  const runsDir = tmpRunsDir();
  assert.equal(getRun("does-not-exist", { runsDir }), null);
});

test("listRuns returns every run in a runs dir, newest first", () => {
  const runsDir = tmpRunsDir();
  const first = triggerRun({ target: "A" }, { runsDir });
  const second = triggerRun({ target: "B" }, { runsDir });

  const runs = listRuns({ runsDir });

  assert.equal(runs.length, 2);
  assert.deepEqual(runs.map((r) => r.id), [second.id, first.id]);
});

test("listRuns returns an empty array when the runs dir does not exist yet", () => {
  const runsDir = path.join(tmpRunsDir(), "does-not-exist-yet");
  assert.deepEqual(listRuns({ runsDir }), []);
});

test("updateRun merges a status/stage transition and appends to history", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Publishing a new post" }, { runsDir });

  const updated = updateRun(created.id, { status: "running", stage: "outline" }, { runsDir });

  assert.equal(updated.status, "running");
  assert.equal(updated.stage, "outline");
  assert.equal(updated.target, created.target);
  assert.ok(updated.updatedAt >= created.updatedAt);
  assert.equal(updated.history.length, 2);
  assert.equal(updated.history[1].status, "running");
  assert.equal(updated.history[1].stage, "outline");

  const reloaded = getRun(created.id, { runsDir });
  assert.deepEqual(reloaded, updated);
});

test("updateRun throws for an unknown run id", () => {
  const runsDir = tmpRunsDir();
  assert.throws(() => updateRun("does-not-exist", { status: "running" }, { runsDir }), /does-not-exist/);
});

test("updateRun rejects an unrecognized status", () => {
  const runsDir = tmpRunsDir();
  const created = triggerRun({ target: "Publishing a new post" }, { runsDir });
  assert.throws(() => updateRun(created.id, { status: "bogus" }, { runsDir }), /status/i);
});
