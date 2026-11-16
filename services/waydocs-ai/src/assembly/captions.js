/**
 * REQ-010 caption support. Builds an SRT (SubRip) caption file directly from
 * Phase 7's `run.narration.segments[]` -- same text and timing already
 * synthesized to audio, per contracts.md Phase 7 ("Output artifact shape
 * Phase 8 needs"). Embedded as a soft subtitle stream (see filterGraph.js),
 * not burned in, so masking (Q-009) is never at risk of being covered by
 * caption text and a viewer can toggle captions off.
 */

function formatSrtTimestamp(ms) {
  const totalMs = Math.max(0, Math.round(ms));
  const hours = Math.floor(totalMs / 3600000);
  const minutes = Math.floor((totalMs % 3600000) / 60000);
  const seconds = Math.floor((totalMs % 60000) / 1000);
  const millis = totalMs % 1000;
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)},${pad(millis, 3)}`;
}

/** Builds an SRT-formatted string from narration segments. `""` if empty. */
export function buildSrt(segments) {
  if (!segments || segments.length === 0) return "";

  const cues = segments.map((segment, index) => {
    const cueNumber = index + 1;
    const timing = `${formatSrtTimestamp(segment.startMs)} --> ${formatSrtTimestamp(segment.endMs)}`;
    return `${cueNumber}\n${timing}\n${segment.text}\n`;
  });

  return `${cues.join("\n")}\n`;
}
