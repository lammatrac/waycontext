/**
 * The trigger interface's persistence layer (Phase 2, Q-001 shell).
 *
 * A run is the unit WayDocs AI's pipeline (outline -> plan -> approval ->
 * execution -> assembly -> publish, owned by Phases 4/6/9 respectively)
 * moves through. This module only owns creating one, reading it back, and
 * recording coarse status/stage transitions -- not the pipeline logic
 * itself.
 *
 * File-backed, one JSON file per run, because the CLI's own two-step flow
 * (`run` in one process, `status`/`list` in a later one) needs a run to
 * survive past the process that created it; an in-memory store would not.
 * See contracts.md, Phase 2, for why this isn't a DB/queue yet (Phase 10
 * hardening's territory) and isn't MCP/HTTP yet (out of this phase's scope).
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const RUN_STATUSES = Object.freeze(["pending", "running", "succeeded", "failed"]);

// Phase 10 fix (contracts.md, flagged since Phase 2/4/5): `createdAt` has
// only millisecond resolution, so two `triggerRun` calls in the same
// millisecond previously sorted ambiguously in `listRuns` (the sort
// compared equal, so `Array.prototype.sort`'s relative order for ties was
// unspecified) -- a same-process-only monotonic counter, used purely as a
// `listRuns` tie-breaker (never exposed as part of the ordering
// guarantee across separate CLI processes -- this package remains a
// placeholder file-backed store per Phase 2's contract, not a real
// DB/queue with cross-process sequence numbers).
let runSequenceCounter = 0;
function nextRunSequence() {
  runSequenceCounter += 1;
  return runSequenceCounter;
}

const DEFAULT_RUNS_DIR = path.join(
  path.dirname(new URL(import.meta.url).pathname),
  "..",
  "..",
  ".runs",
);

function resolveRunsDir(options) {
  return (options && options.runsDir) || process.env.WAYDOCS_AI_RUNS_DIR || DEFAULT_RUNS_DIR;
}

function runPath(runsDir, id) {
  return path.join(runsDir, `${id}.json`);
}

function readRun(runsDir, id) {
  try {
    const raw = fs.readFileSync(runPath(runsDir, id), "utf8");
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

function writeRun(runsDir, run) {
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(runPath(runsDir, run.id), JSON.stringify(run, null, 2));
}

/**
 * Creates a new run and persists it. `target` describes what should be
 * documented (e.g. a workflow/module name) -- deciding what qualifies as a
 * documentable workflow is Phase 4's (Q-002), not this module's.
 */
export function triggerRun(input, options) {
  const target = input && input.target;
  if (!target || typeof target !== "string" || target.trim() === "") {
    throw new Error("triggerRun requires a non-empty `target`");
  }

  const runsDir = resolveRunsDir(options);
  const now = new Date().toISOString();
  const run = {
    id: randomUUID(),
    target,
    trigger: {
      type: "operator",
      requestedBy: (input && input.requestedBy) || null,
    },
    notes: (input && input.notes) || null,
    status: "pending",
    stage: null,
    createdAt: now,
    updatedAt: now,
    history: [{ status: "pending", stage: null, at: now }],
    _createdSeq: nextRunSequence(),
  };

  writeRun(runsDir, run);
  return run;
}

/** Reads a run back by id. Returns `null` if it doesn't exist. */
export function getRun(id, options) {
  const runsDir = resolveRunsDir(options);
  return readRun(runsDir, id);
}

/** Lists every run in the runs dir, newest first. */
export function listRuns(options) {
  const runsDir = resolveRunsDir(options);
  let files;
  try {
    files = fs.readdirSync(runsDir);
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }

  return files
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(runsDir, f), "utf8")))
    .sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
      // Same-millisecond tie: fall back to the in-process creation
      // sequence (see `nextRunSequence` above). Runs created by a
      // different process (no `_createdSeq`, or one from a prior process'
      // counter) fall back to 0 -- an accepted limitation of this
      // placeholder file-backed store, not a new one introduced here.
      const aSeq = typeof a._createdSeq === "number" ? a._createdSeq : 0;
      const bSeq = typeof b._createdSeq === "number" ? b._createdSeq : 0;
      return bSeq - aSeq;
    });
}

/**
 * Merges a status/stage transition into an existing run and appends it to
 * `history`. `stage` is deliberately free-form -- later phases (4/6/9) set
 * whatever phase-specific value they need without this module having to
 * know their vocabulary up front.
 */
export function updateRun(id, patch, options) {
  const runsDir = resolveRunsDir(options);
  const existing = readRun(runsDir, id);
  if (!existing) {
    throw new Error(`updateRun: no such run "${id}"`);
  }

  if (patch && "status" in patch && !RUN_STATUSES.includes(patch.status)) {
    throw new Error(
      `updateRun: unrecognized status "${patch.status}" (expected one of ${RUN_STATUSES.join(", ")})`,
    );
  }

  const now = new Date().toISOString();
  const updated = {
    ...existing,
    ...patch,
    updatedAt: now,
    history: [
      ...existing.history,
      {
        status: (patch && patch.status) || existing.status,
        stage: patch && "stage" in patch ? patch.stage : existing.stage,
        at: now,
      },
    ],
  };

  writeRun(runsDir, updated);
  return updated;
}
