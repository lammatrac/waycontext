/**
 * Video assembly orchestrator (Phase 8): REQ-009 (mux recorded video +
 * narration audio), REQ-010 (masking always, captions by default, opt-in
 * cursor-highlight/zoom), Q-009's video-masking half.
 *
 * Ties together this directory's pure helpers (masking.js, captions.js,
 * filterGraph.js) and the real-ffmpeg wrapper (ffmpegRunner.js) into one
 * `assembleVideo(...)` call. Consumes Phase 6's recorded video +
 * `credentialSteps` and Phase 7's `narration` -- see contracts.md, Phase
 * 8, for the exact input/output shape this is bound to.
 */
import fs from "node:fs";
import path from "node:path";

import { AssemblyError, computeMaskRanges } from "./masking.js";
import { buildSrt } from "./captions.js";
import { buildMainArgs } from "./filterGraph.js";
import { runFfmpeg, probeDurationSec, probeVideoDimensions } from "./ffmpegRunner.js";

export { AssemblyError };

/**
 * `options`:
 *   - `videoPath` (required) -- Phase 6's `run.recording.videoPath`.
 *   - `narration` (required) -- Phase 7's `run.narration` shape
 *     (`{ language, voice, totalDurationMs, segments: [{audioPath,
 *     startMs, endMs, text, ...}] }`); `segments` may be empty.
 *   - `credentialSteps` -- Phase 6's `run.credentialSteps`
 *     (`[{stepIndex, startedAt, endedAt}]`); may be empty.
 *   - `videoStartedAt` (required) -- ISO8601; see masking.js
 *     `deriveVideoStartedAt` for how a caller derives this from a run.
 *   - `outputDir` (required) -- where `tutorial-final.mp4` (and, if
 *     captions are enabled, `captions.srt`) are written.
 *   - `options.paddingMs` -- mask-range padding, see masking.js (default
 *     1500ms).
 *   - `options.captions` -- default `true` (soft mov_text subtitle track
 *     built from `narration.segments`); `false` disables it.
 *   - `options.cursorHighlights`, `options.zoomRegions` -- opt-in REQ-010
 *     effects, see filterGraph.js; empty/omitted by default (no upstream
 *     phase produces this data automatically).
 *
 * Returns `{ outputPath, durationMs, maskedRanges, captionsPath }`.
 */
export async function assembleVideo(spec) {
  const { videoPath, narration, credentialSteps = [], videoStartedAt, outputDir, options = {} } = spec;

  if (!videoPath) throw new AssemblyError("missing_video_path");
  if (!narration || !Array.isArray(narration.segments)) {
    throw new AssemblyError("missing_narration", { hint: "narration.segments must be an array (possibly empty)" });
  }
  if (!videoStartedAt) throw new AssemblyError("missing_video_started_at");
  if (!outputDir) throw new AssemblyError("missing_output_dir");

  const { paddingMs, captions = true, cursorHighlights = [], zoomRegions = [] } = options;

  fs.mkdirSync(outputDir, { recursive: true });

  const maskedRanges = computeMaskRanges(credentialSteps, videoStartedAt, { paddingMs });

  const [videoDurationSec, { width: frameWidth, height: frameHeight }] = await Promise.all([
    probeDurationSec(videoPath),
    probeVideoDimensions(videoPath),
  ]);

  const narrationDurationSec = (narration.totalDurationMs || 0) / 1000;
  const targetDurationSec = Math.max(videoDurationSec, narrationDurationSec);
  const audioTargetDurationSec = targetDurationSec > 0 ? targetDurationSec : undefined;
  const videoExtraPadSec = Math.max(0, narrationDurationSec - videoDurationSec);

  let captionsPath;
  if (captions && narration.segments.length > 0) {
    captionsPath = path.join(outputDir, "captions.srt");
    fs.writeFileSync(captionsPath, buildSrt(narration.segments));
  }

  const outputPath = path.join(outputDir, "tutorial-final.mp4");

  const args = buildMainArgs({
    videoPath,
    narrationSegments: narration.segments,
    maskRanges: maskedRanges,
    cursorHighlights,
    zoomRegions,
    frameWidth,
    frameHeight,
    audioTargetDurationSec,
    videoExtraPadSec: videoExtraPadSec > 0 ? videoExtraPadSec : undefined,
    captionsPath,
    outputPath,
  });

  await runFfmpeg(args);

  const durationSec = await probeDurationSec(outputPath);

  return {
    outputPath,
    durationMs: Math.round(durationSec * 1000),
    maskedRanges,
    captionsPath: captionsPath || null,
  };
}
