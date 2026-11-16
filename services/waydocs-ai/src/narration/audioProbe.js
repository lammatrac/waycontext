import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { TtsSynthesisError } from "./ttsProvider.js";

const execFileAsync = promisify(execFile);

/** Measures the real duration of an audio file with ffprobe, in whole milliseconds. */
export async function probeDurationMs(audioPath, { ffprobePath = "ffprobe" } = {}) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(ffprobePath, [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "csv=p=0",
      audioPath,
    ]));
  } catch (err) {
    throw new TtsSynthesisError("probe_failed", { cause: err.code || err.message });
  }
  const seconds = Number.parseFloat(String(stdout).trim());
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new TtsSynthesisError("probe_failed", { output: String(stdout).trim().slice(0, 100) });
  }
  return Math.round(seconds * 1000);
}
