import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { runAssemblyStage, AssemblyError } from "../src/assembly/assemblyStage.js";
import { triggerRun, updateRun, getRun } from "../src/orchestrator/runStore.js";
import { createLocalTtsProvider, synthesizeNarrationAudio } from "../src/narration/ttsProvider.js";

const execFileAsync = promisify(execFile);

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "waydocs-ai-assemblystage-test-"));
}

async function generateTestVideo(outputPath, { durationSec = 2, width = 32, height = 32, fps = 5 } = {}) {
  await execFileAsync("ffmpeg", [
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc=duration=${durationSec}:size=${width}x${height}:rate=${fps}`,
    "-pix_fmt",
    "yuv420p",
    outputPath,
  ]);
}

test("runAssemblyStage assembles Phase 6's recording + Phase 7's narration and records the result on the run", async () => {
  const runsDir = tmpDir();
  const mediaDir = tmpDir();

  const run = triggerRun({ target: "Publishing a post" }, { runsDir });
  updateRun(run.id, { status: "running", stage: "executing" }, { runsDir });

  const videoPath = path.join(mediaDir, run.id, "video.webm");
  fs.mkdirSync(path.dirname(videoPath), { recursive: true });
  await generateTestVideo(videoPath, { durationSec: 2 });

  const provider = createLocalTtsProvider();
  const narration = await synthesizeNarrationAudio(
    { language: "en", lines: [{ stepIndex: 0, action: "goto", text: "Navigate.", source: "plan" }] },
    { provider, outputDir: path.join(mediaDir, run.id, "narration") },
  );

  updateRun(
    run.id,
    {
      status: "succeeded",
      stage: "executed",
      recording: { videoPath, tracePath: null },
      credentialSteps: [],
      narration: { ...narration, generatedAt: new Date().toISOString() },
    },
    { runsDir },
  );

  const updated = await runAssemblyStage(run.id, { runsDir, mediaDir });

  assert.equal(updated.stage, "assembled");
  assert.ok(fs.existsSync(updated.assembly.outputPath));
  assert.ok(updated.assembly.outputPath.endsWith("tutorial-final.mp4"));
  assert.equal(updated.assembly.maskedRanges.length, 0);

  const reread = getRun(run.id, { runsDir });
  assert.equal(reread.stage, "assembled");
  assert.equal(reread.assembly.outputPath, updated.assembly.outputPath);
});

test("runAssemblyStage throws AssemblyError when the run has no recording yet", async () => {
  const runsDir = tmpDir();
  const run = triggerRun({ target: "Publishing a post" }, { runsDir });

  await assert.rejects(
    () => runAssemblyStage(run.id, { runsDir }),
    (err) => err instanceof AssemblyError && err.details.reason === "missing_recording",
  );
});

test("runAssemblyStage throws AssemblyError when the run has no narration yet", async () => {
  const runsDir = tmpDir();
  const mediaDir = tmpDir();
  const run = triggerRun({ target: "Publishing a post" }, { runsDir });
  updateRun(run.id, { status: "running", stage: "executing" }, { runsDir });

  const videoPath = path.join(mediaDir, run.id, "video.webm");
  fs.mkdirSync(path.dirname(videoPath), { recursive: true });
  await generateTestVideo(videoPath, { durationSec: 1 });
  updateRun(run.id, { status: "succeeded", stage: "executed", recording: { videoPath, tracePath: null } }, { runsDir });

  await assert.rejects(
    () => runAssemblyStage(run.id, { runsDir, mediaDir }),
    (err) => err instanceof AssemblyError && err.details.reason === "missing_narration_on_run",
  );
});
