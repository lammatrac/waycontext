/**
 * Bridges the video assembler into Phase 2's run store, mirroring Phase
 * 4/7's `runOutlineStage`/`runNarrationStage` pattern: pull the inputs this
 * stage needs off an existing run (Phase 6's `recording`/`credentialSteps`,
 * Phase 7's `narration`), build the artifact, persist it via `updateRun`'s
 * additive-patch mechanism.
 */
import path from "node:path";

import { getRun, updateRun } from "../orchestrator/runStore.js";
import { AssemblyError, deriveVideoStartedAt } from "./masking.js";
import { assembleVideo } from "./videoAssembler.js";

export { AssemblyError };

/**
 * `runId` -- an existing run that has reached Phase 6's `recording` +
 * Phase 7's `narration` (both required on the run record; this stage
 * throws AssemblyError if either is missing). `options`:
 * `{ runsDir?, mediaDir?, assemblyOptions?, generatedAt? }` --
 * `assemblyOptions` is passed straight through as `assembleVideo`'s
 * `options` (paddingMs/captions/cursorHighlights/zoomRegions). Output files
 * land under `<mediaDir>/<runId>/assembly/` when `mediaDir` is passed
 * (mirrors Phase 6/7's `<mediaDir>/<runId>/...` convention).
 */
export async function runAssemblyStage(runId, options = {}) {
  const { runsDir, mediaDir, assemblyOptions, generatedAt } = options;

  const run = getRun(runId, { runsDir });
  if (!run) {
    throw new AssemblyError("run_not_found", { runId });
  }
  if (!run.recording || !run.recording.videoPath) {
    throw new AssemblyError("missing_recording", {
      runId,
      hint: "run.recording.videoPath is required (Phase 6 must have executed successfully first)",
    });
  }
  if (!run.narration) {
    throw new AssemblyError("missing_narration_on_run", {
      runId,
      hint: "run.narration is required (Phase 7's runNarrationStage must have run first)",
    });
  }

  const videoStartedAt = deriveVideoStartedAt(run);
  const outputDir = mediaDir ? path.join(mediaDir, runId, "assembly") : path.join(process.cwd(), ".assembly", runId);

  const assembly = await assembleVideo({
    videoPath: run.recording.videoPath,
    narration: run.narration,
    credentialSteps: run.credentialSteps || [],
    videoStartedAt,
    outputDir,
    options: assemblyOptions,
  });

  return updateRun(
    runId,
    {
      stage: "assembled",
      assembly: { ...assembly, generatedAt: generatedAt || new Date().toISOString() },
    },
    { runsDir },
  );
}
