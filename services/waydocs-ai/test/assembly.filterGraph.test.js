import test from "node:test";
import assert from "node:assert/strict";

import { buildMainFilterGraph, buildMainArgs } from "../src/assembly/filterGraph.js";

test("buildMainFilterGraph delays and mixes each narration segment by its startMs, without volume normalization", () => {
  const { filterComplex, videoLabel, audioLabel } = buildMainFilterGraph({
    narrationSegments: [
      { startMs: 0 },
      { startMs: 2500 },
    ],
    maskRanges: [],
  });

  assert.match(filterComplex, /\[1:a\]adelay=0(:all=1)?\[an0\]/);
  assert.match(filterComplex, /\[2:a\]adelay=2500(:all=1)?\[an1\]/);
  assert.match(filterComplex, /\[an0\]\[an1\]amix=inputs=2:duration=longest:normalize=0/);
  assert.equal(videoLabel, "[vout]");
  assert.equal(audioLabel, "[aout]");
});

test("buildMainFilterGraph chains a drawbox mask filter for every mask range, gated by enable=between(t,...)", () => {
  const { filterComplex } = buildMainFilterGraph({
    narrationSegments: [{ startMs: 0 }],
    maskRanges: [
      { stepIndex: 0, startSec: 2.5, endSec: 4.5 },
      { stepIndex: 1, startSec: 10, endSec: 12 },
    ],
  });

  assert.match(filterComplex, /drawbox=x=0:y=0:w=iw:h=ih:color=black@1(\.0)?:t=fill:enable='between\(t,2\.5,4\.5\)'/);
  assert.match(filterComplex, /drawbox=x=0:y=0:w=iw:h=ih:color=black@1(\.0)?:t=fill:enable='between\(t,10,12\)'/);
});

test("buildMainFilterGraph with no narration segments still produces a silent audio track", () => {
  const { filterComplex, audioLabel } = buildMainFilterGraph({ narrationSegments: [], maskRanges: [] });

  assert.match(filterComplex, /anullsrc/);
  assert.equal(audioLabel, "[aout]");
});

test("buildMainArgs produces a full ffmpeg argv with inputs for the video and each narration segment", () => {
  const args = buildMainArgs({
    videoPath: "/tmp/in.webm",
    narrationSegments: [
      { audioPath: "/tmp/seg0.wav", startMs: 0 },
      { audioPath: "/tmp/seg1.wav", startMs: 2500 },
    ],
    maskRanges: [],
    outputPath: "/tmp/out.mp4",
  });

  assert.deepEqual(
    args.slice(0, 7),
    ["-y", "-i", "/tmp/in.webm", "-i", "/tmp/seg0.wav", "-i", "/tmp/seg1.wav"],
  );
  assert.ok(args.includes("-filter_complex"));
  assert.ok(args.includes("[vout]"));
  assert.ok(args.includes("[aout]"));
  assert.equal(args.at(-1), "/tmp/out.mp4");
});

test("buildMainFilterGraph pads the shorter track instead of truncating the longer one", () => {
  const { filterComplex } = buildMainFilterGraph({
    narrationSegments: [{ startMs: 0 }],
    maskRanges: [],
    audioTargetDurationSec: 12,
    videoExtraPadSec: 3,
  });

  assert.match(filterComplex, /apad=whole_dur=12\[aout\]/);
  assert.match(filterComplex, /tpad=stop_mode=clone:stop_duration=3\[vout\]/);
});

test("buildMainArgs never truncates either track with -shortest", () => {
  const args = buildMainArgs({
    videoPath: "/tmp/in.webm",
    narrationSegments: [{ audioPath: "/tmp/seg0.wav", startMs: 0 }],
    maskRanges: [],
    outputPath: "/tmp/out.mp4",
  });

  assert.ok(!args.includes("-shortest"));
});

test("buildMainArgs adds a captions input and soft mov_text subtitle mapping when captionsPath is given", () => {
  const args = buildMainArgs({
    videoPath: "/tmp/in.webm",
    narrationSegments: [{ audioPath: "/tmp/seg0.wav", startMs: 0 }],
    maskRanges: [],
    captionsPath: "/tmp/captions.srt",
    outputPath: "/tmp/out.mp4",
  });

  assert.ok(args.includes("/tmp/captions.srt"));
  assert.ok(args.includes("mov_text"));
});
