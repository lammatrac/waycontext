/**
 * Q-009's video-masking half (Phase 8). Correlates Phase 6's
 * `run.credentialSteps` (wall-clock ISO8601 `startedAt`/`endedAt`, no
 * frame/pixel-region info -- see contracts.md, Phase 6/8) against the
 * recorded video's own timeline, producing full-frame mask time-ranges for
 * `filterGraph.js` to burn into the assembled output.
 *
 * No wall-clock "recording started" timestamp exists anywhere in the run
 * record (Phase 6 never added one). The closest available signal is the
 * `{status:"running", stage:"executing"}` history entry Phase 6 writes
 * immediately before launching the browser/context (and therefore before
 * video recording starts) -- see contracts.md Phase 6, "Integration" /
 * "Run-record fields this phase adds". Using it as `videoStartedAt` is an
 * approximation: browser+context launch take a small, variable number of ms
 * after that timestamp. Per this phase's brief ("mask the full frame ...
 * safe default -- over-masking is acceptable, under-masking is not"), the
 * same principle is applied on the time axis: every derived range is padded
 * by `paddingMs` (default 1500ms) on both ends to absorb this imprecision.
 */

export class AssemblyError extends Error {
  constructor(reason, details = {}) {
    super(`Video assembly failed: ${reason}`);
    this.name = "AssemblyError";
    this.details = { reason, ...details };
  }
}

const DEFAULT_PADDING_MS = 1500;

/**
 * Finds the `at` timestamp of the history entry Phase 6 writes right before
 * launching the browser (`status: "running", stage: "executing"`) -- the
 * best available approximation of when video recording started. Throws if
 * the run has no such entry (e.g. it never reached execution).
 */
export function deriveVideoStartedAt(run) {
  const history = (run && run.history) || [];
  const entry = history.find((h) => h.status === "running" && h.stage === "executing");
  if (!entry) {
    throw new AssemblyError("video_started_at_unknown", {
      hint:
        "no {status:running, stage:executing} entry found in run.history -- " +
        "this run never reached Phase 6 execution, so there is no reference " +
        "point to align credential-step timestamps against the video",
    });
  }
  return entry.at;
}

/**
 * Converts Phase 6's `run.credentialSteps` (wall-clock timestamps) into
 * video-relative mask ranges, in seconds, clamped to `[0, Infinity)` and
 * padded by `paddingMs` on both ends. Full-frame only -- Phase 6 records no
 * screen-region/cursor data, so there is nothing to scope a mask to a
 * sub-region of the frame (documented limitation, see contracts.md).
 */
export function computeMaskRanges(credentialSteps, videoStartedAt, options = {}) {
  const { paddingMs = DEFAULT_PADDING_MS } = options;
  const startedAtMs = Date.parse(videoStartedAt);
  if (Number.isNaN(startedAtMs)) {
    throw new AssemblyError("invalid_video_started_at", { videoStartedAt });
  }

  return (credentialSteps || []).map((step) => {
    const rawStartMs = Date.parse(step.startedAt) - startedAtMs;
    const rawEndMs = Date.parse(step.endedAt) - startedAtMs;
    const startSec = Math.max(0, (rawStartMs - paddingMs) / 1000);
    const endSec = Math.max(startSec, (rawEndMs + paddingMs) / 1000);
    return { stepIndex: step.stepIndex, startSec, endSec };
  });
}
