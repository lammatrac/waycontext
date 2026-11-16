import test from "node:test";
import assert from "node:assert/strict";

import { deriveVideoStartedAt, computeMaskRanges, AssemblyError } from "../src/assembly/masking.js";

const VIDEO_STARTED_AT = "2026-01-01T00:00:02.000Z"; // 2s after epoch-relative t=0

function historyRun(entries) {
  return { id: "run-1", history: entries };
}

test("deriveVideoStartedAt returns the `at` of the {status:running, stage:executing} history entry", () => {
  const run = historyRun([
    { status: "pending", stage: null, at: "2026-01-01T00:00:00.000Z" },
    { status: "running", stage: "executing", at: "2026-01-01T00:00:01.000Z" },
    { status: "succeeded", stage: "executed", at: "2026-01-01T00:00:05.000Z" },
  ]);

  assert.equal(deriveVideoStartedAt(run), "2026-01-01T00:00:01.000Z");
});

test("deriveVideoStartedAt throws AssemblyError when no executing entry exists", () => {
  const run = historyRun([{ status: "pending", stage: null, at: "2026-01-01T00:00:00.000Z" }]);

  assert.throws(
    () => deriveVideoStartedAt(run),
    (err) => err instanceof AssemblyError && err.details.reason === "video_started_at_unknown",
  );
});

test("computeMaskRanges converts a credential step's wall-clock timestamps into video-relative seconds, padded", () => {
  const credentialSteps = [
    { stepIndex: 2, startedAt: "2026-01-01T00:00:05.000Z", endedAt: "2026-01-01T00:00:06.000Z" },
  ];

  const ranges = computeMaskRanges(credentialSteps, VIDEO_STARTED_AT, { paddingMs: 500 });

  // raw: start=3s, end=4s relative to video start; padded by 0.5s each side.
  assert.deepEqual(ranges, [{ stepIndex: 2, startSec: 2.5, endSec: 4.5 }]);
});

test("computeMaskRanges clamps a padded start below 0 to 0", () => {
  const credentialSteps = [
    { stepIndex: 0, startedAt: "2026-01-01T00:00:02.200Z", endedAt: "2026-01-01T00:00:02.400Z" },
  ];

  const [range] = computeMaskRanges(credentialSteps, VIDEO_STARTED_AT, { paddingMs: 1500 });

  assert.equal(range.startSec, 0);
  assert.ok(range.endSec > 0);
});

test("computeMaskRanges defaults paddingMs to 1500ms when not specified", () => {
  const credentialSteps = [
    { stepIndex: 0, startedAt: "2026-01-01T00:00:10.000Z", endedAt: "2026-01-01T00:00:11.000Z" },
  ];

  const [range] = computeMaskRanges(credentialSteps, VIDEO_STARTED_AT);

  // raw: start=8s, end=9s; default padding 1.5s each side.
  assert.equal(range.startSec, 6.5);
  assert.equal(range.endSec, 10.5);
});

test("computeMaskRanges handles multiple credential steps, preserving order", () => {
  const credentialSteps = [
    { stepIndex: 0, startedAt: "2026-01-01T00:00:05.000Z", endedAt: "2026-01-01T00:00:06.000Z" },
    { stepIndex: 3, startedAt: "2026-01-01T00:00:20.000Z", endedAt: "2026-01-01T00:00:21.000Z" },
  ];

  const ranges = computeMaskRanges(credentialSteps, VIDEO_STARTED_AT, { paddingMs: 0 });

  assert.equal(ranges.length, 2);
  assert.equal(ranges[0].stepIndex, 0);
  assert.equal(ranges[1].stepIndex, 3);
});

test("computeMaskRanges returns an empty array when there are no credential steps", () => {
  assert.deepEqual(computeMaskRanges([], VIDEO_STARTED_AT), []);
});
