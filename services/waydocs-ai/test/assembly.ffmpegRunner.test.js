import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { runFfmpeg, probeDurationSec, probeVideoDimensions } from "../src/assembly/ffmpegRunner.js";
import { AssemblyError } from "../src/assembly/masking.js";

const execFileAsync = promisify(execFile);

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "waydocs-ai-ffmpeg-test-"));
}

/** Generates a tiny, real, synthetic test video with no network involved. */
async function generateTestVideo(outputPath, { durationSec = 2, width = 64, height = 48, fps = 5 } = {}) {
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

test("runFfmpeg runs a real ffmpeg invocation and produces the output file", async () => {
  const dir = tmpDir();
  const outputPath = path.join(dir, "out.mp4");

  await runFfmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc=duration=1:size=32x32:rate=5",
    "-pix_fmt",
    "yuv420p",
    outputPath,
  ]);

  assert.ok(fs.existsSync(outputPath));
  assert.ok(fs.statSync(outputPath).size > 0);
});

test("runFfmpeg throws AssemblyError with stderr context on a bad invocation", async () => {
  await assert.rejects(
    () => runFfmpeg(["-y", "-i", "/no/such/file.mp4", "/tmp/wont-be-created.mp4"]),
    (err) => err instanceof AssemblyError && err.details.reason === "ffmpeg_failed" && typeof err.details.stderr === "string",
  );
});

test("probeDurationSec returns the real duration of a generated video, close to the requested length", async () => {
  const dir = tmpDir();
  const videoPath = path.join(dir, "in.mp4");
  await generateTestVideo(videoPath, { durationSec: 2 });

  const duration = await probeDurationSec(videoPath);

  assert.ok(duration >= 1.8 && duration <= 2.3, `expected ~2s, got ${duration}`);
});

test("probeVideoDimensions returns the real width/height of a generated video", async () => {
  const dir = tmpDir();
  const videoPath = path.join(dir, "in.mp4");
  await generateTestVideo(videoPath, { width: 64, height: 48 });

  const { width, height } = await probeVideoDimensions(videoPath);

  assert.equal(width, 64);
  assert.equal(height, 48);
});
