/**
 * Bridges the narration-script builder + TTS synthesis into Phase 2's run
 * store, mirroring Phase 4's `runOutlineStage` pattern
 * (`services/waydocs-ai/src/outline/outlineGenerator.js`): build the
 * artifact, then persist it onto the run via `updateRun`'s additive-patch
 * mechanism.
 */
import path from "node:path";

import { updateRun } from "../orchestrator/runStore.js";
import { buildNarrationScript } from "./script.js";
import { synthesizeNarrationAudio } from "./ttsProvider.js";

/**
 * `runId` — an existing run (Phase 2's `runStore.js`).
 * `plan` — a validated tutorial-plan.json (Phase 1's schema).
 * `options`: `{ provider, runsDir?, mediaDir?, voice?, generatedAt? }` —
 * `provider` is required (a `synthesizeSpeech`-shaped TTS provider, e.g.
 * `createLocalTtsProvider()`). `mediaDir` mirrors Phase 6's convention
 * (`<mediaDir>/<runId>/...`) for where audio files land on disk.
 */
export async function runNarrationStage(runId, plan, options = {}) {
  const { provider, runsDir, mediaDir, voice, generatedAt } = options;

  const script = buildNarrationScript(plan);
  const outputDir = mediaDir ? path.join(mediaDir, runId, "narration") : undefined;
  const narration = await synthesizeNarrationAudio(script, {
    provider,
    voice,
    outputDir,
  });

  return updateRun(
    runId,
    {
      stage: "narrated",
      narration: { ...narration, generatedAt: generatedAt || new Date().toISOString() },
    },
    { runsDir },
  );
}
