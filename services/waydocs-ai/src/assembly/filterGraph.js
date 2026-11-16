/**
 * Pure ffmpeg `-filter_complex` graph / argv builders for the main assembly
 * pass (REQ-009 mux, Q-009 masking, REQ-010 captions/cursor-highlight/zoom).
 * Nothing here spawns a process -- see ffmpegRunner.js for that. Keeping
 * this pure makes the filter-graph logic testable without ever invoking
 * ffmpeg.
 *
 * Input layout for the main pass (fixed order, matches how `buildMainArgs`
 * emits `-i` flags):
 *   0            -- the recorded video (Phase 6's .webm)
 *   1..N         -- one input per narration segment's audio file (Phase 7)
 *   N+1 (opt.)   -- the captions .srt file, only if `captionsPath` is given
 */

/** REQ-010: full-frame mask overlay (Q-009) -- see masking.js for how ranges are derived. */
function drawboxMaskFilterFragment(range) {
  return `drawbox=x=0:y=0:w=iw:h=ih:color=black@1.0:t=fill:enable='between(t,${range.startSec},${range.endSec})'`;
}

/** REQ-010: opt-in cursor-highlight overlay -- an unfilled bordered box around (x,y). */
function cursorHighlightFilterFragment(highlight) {
  const radius = highlight.radius || 24;
  const size = radius * 2;
  const x = highlight.x - radius;
  const y = highlight.y - radius;
  const startSec = highlight.startMs / 1000;
  const endSec = highlight.endMs / 1000;
  return `drawbox=x=${x}:y=${y}:w=${size}:h=${size}:color=yellow:t=4:enable='between(t,${startSec},${endSec})'`;
}

/**
 * REQ-010: opt-in zoom -- a time-gated crop (constant frame size, so the
 * stream stays encodable) rescaled back to the original frame size so the
 * output resolution never changes. Only applied when `frameWidth`/
 * `frameHeight` are known (probed from the source video) and at least one
 * zoom region is given.
 */
function zoomFilterFragment(regions, frameWidth, frameHeight) {
  const wExpr = regions.reduceRight(
    (acc, r) => `if(between(t,${r.startMs / 1000},${r.endMs / 1000}),${r.rect.w},${acc})`,
    "iw",
  );
  const hExpr = regions.reduceRight(
    (acc, r) => `if(between(t,${r.startMs / 1000},${r.endMs / 1000}),${r.rect.h},${acc})`,
    "ih",
  );
  const xExpr = regions.reduceRight(
    (acc, r) => `if(between(t,${r.startMs / 1000},${r.endMs / 1000}),${r.rect.x},${acc})`,
    "0",
  );
  const yExpr = regions.reduceRight(
    (acc, r) => `if(between(t,${r.startMs / 1000},${r.endMs / 1000}),${r.rect.y},${acc})`,
    "0",
  );
  return `crop=w='${wExpr}':h='${hExpr}':x='${xExpr}':y='${yExpr}',scale=${frameWidth}:${frameHeight}`;
}

/**
 * Builds the `-filter_complex` graph for the main assembly pass: delays and
 * mixes narration segments into one audio track (`[aout]`), applies zoom /
 * cursor-highlight / mask video filters in that order (mask always last, so
 * nothing can be drawn over a masked range afterward) into `[vout]`.
 *
 * Returns `{ filterComplex, videoLabel, audioLabel }` -- `videoLabel`/
 * `audioLabel` are the output pad names (`"[vout]"`/`"[aout]"`) to `-map`.
 */
export function buildMainFilterGraph(options) {
  const {
    narrationSegments = [],
    maskRanges = [],
    cursorHighlights = [],
    zoomRegions = [],
    frameWidth,
    frameHeight,
    // Neither track is ever truncated to match the other (no `-shortest`):
    // the shorter of {video, narration} is padded up to match the longer,
    // per EDGE-007 (duration mismatch) -- videoAssembler.js computes both
    // values via ffprobe/narration.totalDurationMs and passes them in.
    audioTargetDurationSec,
    videoExtraPadSec,
  } = options;

  const parts = [];

  // --- audio: delay + mix every narration segment into one track ---
  // Note: `anullsrc` is an unbounded lavfi source -- without an explicit
  // `duration`, ffmpeg would encode forever waiting for it to end (it
  // never does). It gets an explicit duration directly; the
  // adelay/amix/apad path below always terminates on its own because
  // every input there is a real, finite file, so `apad` (which only
  // *extends* an already-ending stream) is enough for that path.
  if (narrationSegments.length === 0) {
    const durationPart = audioTargetDurationSec ? `:duration=${audioTargetDurationSec}` : "";
    parts.push(`anullsrc=channel_layout=mono:sample_rate=8000${durationPart}[aout]`);
  } else {
    const delayed = narrationSegments.map((seg, i) => {
      parts.push(`[${i + 1}:a]adelay=${seg.startMs}:all=1[an${i}]`);
      return `[an${i}]`;
    });
    let audioLabel;
    if (delayed.length === 1) {
      parts.push(`${delayed[0]}anull[apre]`);
      audioLabel = "[apre]";
    } else {
      parts.push(`${delayed.join("")}amix=inputs=${delayed.length}:duration=longest:normalize=0[apre]`);
      audioLabel = "[apre]";
    }

    if (audioTargetDurationSec) {
      parts.push(`${audioLabel}apad=whole_dur=${audioTargetDurationSec}[aout]`);
    } else {
      parts.push(`${audioLabel}anull[aout]`);
    }
  }

  // --- video: zoom -> cursor highlight -> mask (mask always last) ---
  let videoLabel = "[0:v]";
  let stage = 0;
  const nextLabel = () => `[v${++stage}]`;

  if (zoomRegions.length > 0 && frameWidth && frameHeight) {
    const out = nextLabel();
    parts.push(`${videoLabel}${zoomFilterFragment(zoomRegions, frameWidth, frameHeight)}${out}`);
    videoLabel = out;
  }

  for (const highlight of cursorHighlights) {
    const out = nextLabel();
    parts.push(`${videoLabel}${cursorHighlightFilterFragment(highlight)}${out}`);
    videoLabel = out;
  }

  for (const range of maskRanges) {
    const out = nextLabel();
    parts.push(`${videoLabel}${drawboxMaskFilterFragment(range)}${out}`);
    videoLabel = out;
  }

  if (videoExtraPadSec) {
    const out = nextLabel();
    parts.push(`${videoLabel}tpad=stop_mode=clone:stop_duration=${videoExtraPadSec}${out}`);
    videoLabel = out;
  }

  if (videoLabel === "[0:v]") {
    // No video filters applied at all -- still relabel to a fixed, stable
    // pad name so callers don't need to special-case "no effects".
    parts.push(`${videoLabel}null[vout]`);
  } else {
    // Rename the last video stage's output pad to the stable "[vout]" name.
    const last = parts.pop();
    const renamed = last.replace(new RegExp(`\\[v${stage}\\]$`), "[vout]");
    parts.push(renamed);
  }
  videoLabel = "[vout]";

  return { filterComplex: parts.join(";"), videoLabel, audioLabel: "[aout]" };
}

/**
 * Builds the full ffmpeg argv for the main assembly pass: `-i` for the
 * video, one `-i` per narration segment (in order, matching
 * `buildMainFilterGraph`'s input-index assumption), an optional captions
 * `-i` mapped as a soft `mov_text` subtitle stream, the filter graph, and
 * the output encoding options.
 */
export function buildMainArgs(options) {
  const {
    videoPath,
    narrationSegments = [],
    maskRanges = [],
    cursorHighlights = [],
    zoomRegions = [],
    frameWidth,
    frameHeight,
    audioTargetDurationSec,
    videoExtraPadSec,
    captionsPath,
    outputPath,
  } = options;

  // All `-i` inputs must be declared before `-filter_complex`/`-map` --
  // ffmpeg parses input-file options positionally, so an `-i` added after
  // a `-map` targeting it is misread as an option for the *previous* file.
  const args = ["-y", "-i", videoPath];
  for (const seg of narrationSegments) {
    args.push("-i", seg.audioPath);
  }
  const captionsInputIndex = 1 + narrationSegments.length;
  if (captionsPath) {
    args.push("-i", captionsPath);
  }

  const { filterComplex, videoLabel, audioLabel } = buildMainFilterGraph({
    narrationSegments,
    maskRanges,
    cursorHighlights,
    zoomRegions,
    frameWidth,
    frameHeight,
    audioTargetDurationSec,
    videoExtraPadSec,
  });

  args.push("-filter_complex", filterComplex, "-map", videoLabel, "-map", audioLabel);

  if (captionsPath) {
    args.push("-map", `${captionsInputIndex}:s`, "-c:s", "mov_text");
  }

  args.push(
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-movflags",
    "+faststart",
    outputPath,
  );

  return args;
}
