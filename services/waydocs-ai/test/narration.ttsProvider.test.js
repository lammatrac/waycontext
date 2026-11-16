import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { estimateDurationMs, createLocalTtsProvider, synthesizeNarrationAudio } from "../src/narration/ttsProvider.js";

function tmpOutputDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "waydocs-ai-tts-test-"));
}

test("estimateDurationMs scales with word count at the default words-per-minute rate", () => {
  const short = estimateDurationMs("one two three four five"); // 5 words
  const long = estimateDurationMs("one two three four five six seven eight nine ten"); // 10 words

  assert.ok(long > short, `expected ${long} > ${short}`);
  assert.equal(long, short * 2);
});

test("estimateDurationMs applies a floor so very short text still gets a usable duration", () => {
  assert.ok(estimateDurationMs("Hi.") >= 500);
});

test("createLocalTtsProvider's synthesizeSpeech writes a real audio file and returns its path plus duration", async () => {
  const outputDir = tmpOutputDir();
  const provider = createLocalTtsProvider();

  const result = await provider.synthesizeSpeech("Click Publish to finish.", {
    language: "vi",
    outputDir,
  });

  assert.equal(result.language, "vi");
  assert.ok(result.audioPath.startsWith(outputDir));
  assert.ok(fs.existsSync(result.audioPath), "expected the synthesized audio file to exist on disk");
  assert.ok(fs.statSync(result.audioPath).size > 0, "expected a non-empty audio file");
  assert.equal(result.durationMs, estimateDurationMs("Click Publish to finish."));
});

test("createLocalTtsProvider's synthesizeSpeech rejects empty text", async () => {
  const provider = createLocalTtsProvider();

  await assert.rejects(
    () => provider.synthesizeSpeech("", { language: "en", outputDir: tmpOutputDir() }),
    (err) => err.name === "TtsSynthesisError" && err.details.reason === "empty_text",
  );
});

test("createLocalTtsProvider's synthesizeSpeech rejects a missing language", async () => {
  const provider = createLocalTtsProvider();

  await assert.rejects(
    () => provider.synthesizeSpeech("Hello", { outputDir: tmpOutputDir() }),
    (err) => err.name === "TtsSynthesisError" && err.details.reason === "missing_language",
  );
});

test("synthesizeNarrationAudio produces one timed segment per script line, sequential and non-overlapping", async () => {
  const provider = createLocalTtsProvider();
  const outputDir = tmpOutputDir();
  const script = {
    language: "vi",
    lines: [
      { stepIndex: 0, action: "goto", text: "Mở trang quản trị.", source: "plan" },
      { stepIndex: 1, action: "click", text: "Nhấn Xuất bản.", source: "plan" },
    ],
  };

  const narration = await synthesizeNarrationAudio(script, { provider, outputDir });

  assert.equal(narration.language, "vi");
  assert.equal(narration.segments.length, 2);

  const [first, second] = narration.segments;
  assert.equal(first.stepIndex, 0);
  assert.equal(first.startMs, 0);
  assert.equal(first.endMs, first.durationMs);
  assert.equal(second.startMs, first.endMs);
  assert.equal(second.endMs, second.startMs + second.durationMs);
  assert.equal(narration.totalDurationMs, second.endMs);
});
