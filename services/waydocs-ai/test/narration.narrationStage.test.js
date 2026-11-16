import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { triggerRun, getRun } from "../src/orchestrator/runStore.js";
import { newTutorialPlan } from "../src/tutorial/schema.js";
import { createLocalTtsProvider } from "../src/narration/ttsProvider.js";
import { runNarrationStage } from "../src/narration/narrationStage.js";

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("runNarrationStage synthesizes narration audio and records it on the run via updateRun", async () => {
  const runsDir = tmpDir("waydocs-ai-runs-test-");
  const mediaDir = tmpDir("waydocs-ai-media-test-");
  const run = triggerRun({ target: "Publish a post" }, { runsDir });
  const plan = newTutorialPlan({
    title: "Publish a post",
    language: "vi",
    steps: [
      { action: "goto", url: "https://staging.example.com/wp-admin/", narration: "Mở trang quản trị." },
      { action: "click", target: "Xuất bản" },
    ],
  });
  const provider = createLocalTtsProvider();

  const updated = await runNarrationStage(run.id, plan, { provider, runsDir, mediaDir });

  assert.equal(updated.stage, "narrated");
  assert.equal(updated.narration.language, "vi");
  assert.equal(updated.narration.segments.length, 2);
  assert.ok(updated.narration.segments.every((seg) => fs.existsSync(seg.audioPath)));

  const persisted = getRun(run.id, { runsDir });
  assert.equal(persisted.narration.segments.length, 2);
});
