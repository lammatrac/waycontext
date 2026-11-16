import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { assembleVideo } from "../src/assembly/videoAssembler.js";
import { createLocalTtsProvider, synthesizeNarrationAudio } from "../src/narration/ttsProvider.js";

const execFileAsync = promisify(execFile);

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "waydocs-ai-assembler-test-"));
}

async function generateTestVideo(outputPath, { durationSec = 3, width = 32, height = 32, fps = 5 } = {}) {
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

async function ffprobeStreamTypes(filePath) {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=codec_type",
    "-of",
    "csv=p=0",
    filePath,
  ]);
  return stdout.trim().split("\n").filter(Boolean);
}

/** Average grayscale brightness (0-255) of a single frame at `atSec`, for masking checks. */
async function averageFrameBrightness(filePath, atSec) {
  const { stdout } = await execFileAsync(
    "ffmpeg",
    [
      "-ss",
      String(atSec),
      "-i",
      filePath,
      "-frames:v",
      "1",
      "-vf",
      "scale=8:8",
      "-pix_fmt",
      "gray",
      "-f",
      "rawvideo",
      "-",
    ],
    { encoding: "buffer", maxBuffer: 1024 * 1024 },
  );
  const bytes = stdout;
  const sum = bytes.reduce((acc, b) => acc + b, 0);
  return sum / bytes.length;
}

async function makeNarration(lines, outputDir) {
  const provider = createLocalTtsProvider();
  const script = { language: "en", lines };
  return synthesizeNarrationAudio(script, { provider, outputDir });
}

test("assembleVideo produces a real mp4 with both a video and audio stream", async () => {
  const dir = tmpDir();
  const videoPath = path.join(dir, "in.webm");
  await generateTestVideo(videoPath, { durationSec: 2 });
  const narration = await makeNarration(
    [{ stepIndex: 0, action: "goto", text: "Navigate to the dashboard.", source: "plan" }],
    path.join(dir, "narration"),
  );

  const result = await assembleVideo({
    videoPath,
    narration,
    credentialSteps: [],
    videoStartedAt: "2026-01-01T00:00:00.000Z",
    outputDir: dir,
  });

  assert.ok(fs.existsSync(result.outputPath));
  assert.ok(result.outputPath.endsWith(".mp4"));
  const streamTypes = await ffprobeStreamTypes(result.outputPath);
  assert.ok(streamTypes.includes("video"));
  assert.ok(streamTypes.includes("audio"));
});

test("assembleVideo pads the video to at least the narration's total duration (EDGE-007)", async () => {
  const dir = tmpDir();
  const videoPath = path.join(dir, "in.webm");
  await generateTestVideo(videoPath, { durationSec: 1 }); // short video

  // Long narration text -> long estimated duration, well beyond the 1s video.
  const longText = new Array(40).fill("word").join(" ");
  const narration = await makeNarration(
    [{ stepIndex: 0, action: "goto", text: longText, source: "plan" }],
    path.join(dir, "narration"),
  );

  const result = await assembleVideo({
    videoPath,
    narration,
    credentialSteps: [],
    videoStartedAt: "2026-01-01T00:00:00.000Z",
    outputDir: dir,
  });

  const narrationSec = narration.totalDurationMs / 1000;
  assert.ok(result.durationMs / 1000 >= narrationSec - 0.5, `expected output >= ~${narrationSec}s, got ${result.durationMs / 1000}s`);
});

test("assembleVideo masks the frame during a credential step's time range but not outside it", async () => {
  const dir = tmpDir();
  const videoPath = path.join(dir, "in.webm");
  await generateTestVideo(videoPath, { durationSec: 6 });
  const narration = await makeNarration(
    [{ stepIndex: 0, action: "goto", text: "Navigate.", source: "plan" }],
    path.join(dir, "narration"),
  );

  const videoStartedAt = "2026-01-01T00:00:00.000Z";
  const credentialSteps = [
    {
      stepIndex: 1,
      startedAt: "2026-01-01T00:00:03.000Z", // 3s into the video
      endedAt: "2026-01-01T00:00:03.500Z",
    },
  ];

  const result = await assembleVideo({
    videoPath,
    narration,
    credentialSteps,
    videoStartedAt,
    outputDir: dir,
    options: { paddingMs: 200 },
  });

  assert.equal(result.maskedRanges.length, 1);
  const insideMaskSec = 3.2; // well within [2.8, 3.7]
  const outsideMaskSec = 5.5;

  const insideBrightness = await averageFrameBrightness(result.outputPath, insideMaskSec);
  const outsideBrightness = await averageFrameBrightness(result.outputPath, outsideMaskSec);

  assert.ok(insideBrightness < 15, `expected near-black inside mask range, got ${insideBrightness}`);
  assert.ok(outsideBrightness > 30, `expected non-black outside mask range, got ${outsideBrightness}`);
});

test("assembleVideo embeds a soft subtitle stream built from narration text when captions are enabled (default)", async () => {
  const dir = tmpDir();
  const videoPath = path.join(dir, "in.webm");
  await generateTestVideo(videoPath, { durationSec: 2 });
  const narration = await makeNarration(
    [{ stepIndex: 0, action: "goto", text: "Navigate to the dashboard.", source: "plan" }],
    path.join(dir, "narration"),
  );

  const result = await assembleVideo({
    videoPath,
    narration,
    credentialSteps: [],
    videoStartedAt: "2026-01-01T00:00:00.000Z",
    outputDir: dir,
  });

  const streamTypes = await ffprobeStreamTypes(result.outputPath);
  assert.ok(streamTypes.includes("subtitle"));
  assert.ok(fs.existsSync(result.captionsPath));
});

test("assembleVideo applies opt-in cursor-highlight and zoom effects without breaking the pipeline", async () => {
  const dir = tmpDir();
  const videoPath = path.join(dir, "in.webm");
  await generateTestVideo(videoPath, { durationSec: 3, width: 64, height: 64 });
  const narration = await makeNarration(
    [{ stepIndex: 0, action: "click", text: 'Click "Publish".', source: "plan" }],
    path.join(dir, "narration"),
  );

  const result = await assembleVideo({
    videoPath,
    narration,
    credentialSteps: [],
    videoStartedAt: "2026-01-01T00:00:00.000Z",
    outputDir: dir,
    options: {
      cursorHighlights: [{ startMs: 500, endMs: 1500, x: 32, y: 32, radius: 10 }],
      zoomRegions: [{ startMs: 1500, endMs: 2500, rect: { x: 0, y: 0, w: 32, h: 32 } }],
    },
  });

  assert.ok(fs.existsSync(result.outputPath));
  const streamTypes = await ffprobeStreamTypes(result.outputPath);
  assert.ok(streamTypes.includes("video"));
  assert.ok(streamTypes.includes("audio"));
});

test("assembleVideo works with zero narration segments (silent narration track)", async () => {
  const dir = tmpDir();
  const videoPath = path.join(dir, "in.webm");
  await generateTestVideo(videoPath, { durationSec: 1 });

  const result = await assembleVideo({
    videoPath,
    narration: { language: "en", voice: "default", totalDurationMs: 0, segments: [] },
    credentialSteps: [],
    videoStartedAt: "2026-01-01T00:00:00.000Z",
    outputDir: dir,
  });

  assert.ok(fs.existsSync(result.outputPath));
});
