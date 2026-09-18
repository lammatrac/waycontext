import test from "node:test";
import assert from "node:assert/strict";

import { buildSrt } from "../src/assembly/captions.js";

test("buildSrt produces one numbered cue per narration segment with SRT timestamp formatting", () => {
  const segments = [
    { stepIndex: 0, text: "Navigate to the dashboard.", startMs: 0, endMs: 2500 },
    { stepIndex: 1, text: 'Click "Publish".', startMs: 2500, endMs: 5200 },
  ];

  const srt = buildSrt(segments);

  assert.equal(
    srt,
    [
      "1",
      "00:00:00,000 --> 00:00:02,500",
      "Navigate to the dashboard.",
      "",
      "2",
      "00:00:02,500 --> 00:00:05,200",
      'Click "Publish".',
      "",
      "",
    ].join("\n"),
  );
});

test("buildSrt formats hours/minutes correctly for long timestamps", () => {
  const segments = [{ stepIndex: 0, text: "Long tutorial.", startMs: 3661234, endMs: 3665000 }];

  const srt = buildSrt(segments);

  assert.match(srt, /01:01:01,234 --> 01:01:05,000/);
});

test("buildSrt returns an empty string for no segments", () => {
  assert.equal(buildSrt([]), "");
});
