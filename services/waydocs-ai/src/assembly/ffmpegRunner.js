/**
 * Thin wrapper around the real `ffmpeg`/`ffprobe` binaries via
 * `node:child_process` -- no `fluent-ffmpeg` or other npm wrapper package
 * (see contracts.md, Phase 8, "FFmpeg dependency choice": this package's
 * existing convention, per Phase 6/Playwright, is to depend on the real
 * underlying tool directly; a thin exec wrapper avoids an extra,
 * unmaintained dependency for a security-relevant module).
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { AssemblyError } from "./masking.js";

const execFileAsync = promisify(execFile);

/** Runs `ffmpeg` with `args`. Throws AssemblyError("ffmpeg_failed") with stderr on failure. */
export async function runFfmpeg(args) {
  try {
    await execFileAsync("ffmpeg", args, { maxBuffer: 1024 * 1024 * 64 });
  } catch (err) {
    throw new AssemblyError("ffmpeg_failed", {
      args,
      stderr: (err && err.stderr) || String(err),
    });
  }
}

/** Returns a file's duration in seconds, probed via `ffprobe`. */
export async function probeDurationSec(filePath) {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "csv=p=0",
      filePath,
    ]);
    const duration = parseFloat(stdout.trim());
    if (Number.isNaN(duration)) {
      throw new AssemblyError("ffprobe_duration_unparseable", { filePath, stdout });
    }
    return duration;
  } catch (err) {
    if (err instanceof AssemblyError) throw err;
    throw new AssemblyError("ffprobe_failed", { filePath, stderr: (err && err.stderr) || String(err) });
  }
}

/** Returns `{ width, height }` of a video's first video stream, probed via `ffprobe`. */
export async function probeVideoDimensions(filePath) {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height",
      "-of",
      "csv=s=x:p=0",
      filePath,
    ]);
    const [width, height] = stdout.trim().split("x").map(Number);
    if (!width || !height) {
      throw new AssemblyError("ffprobe_dimensions_unparseable", { filePath, stdout });
    }
    return { width, height };
  } catch (err) {
    if (err instanceof AssemblyError) throw err;
    throw new AssemblyError("ffprobe_failed", { filePath, stderr: (err && err.stderr) || String(err) });
  }
}
