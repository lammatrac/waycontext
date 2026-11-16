/**
 * TTS synthesis interface (Phase 7, REQ-008 / AC-006).
 *
 * `synthesizeSpeech(text, { language, voice }) => Promise<{ audioPath,
 * durationMs }>` is the provider shape every implementation (fake or real)
 * must satisfy — see contracts.md, Phase 7, for exactly what a real
 * provider (e.g. OpenAI TTS) must additionally do that this local fake
 * does not (an actual network call, real language->voice selection,
 * measuring true audio duration instead of estimating it from word count).
 *
 * No production code in this module ever calls a network API or requires
 * one to be reachable — `createLocalTtsProvider` is a genuine local
 * implementation (writes a real, tiny, silent, deterministic-length .wav
 * file to disk) used by every test in this package.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export class TtsSynthesisError extends Error {
  constructor(reason, details = {}) {
    super(`TTS synthesis failed: ${reason}`);
    this.name = "TtsSynthesisError";
    this.details = { reason, ...details };
  }
}

export const DEFAULT_WORDS_PER_MINUTE = 150;

const MIN_DURATION_MS = 500;

/**
 * A deterministic duration estimate for `text`, in milliseconds, at
 * `wordsPerMinute`. Used by the local fake provider in place of measuring
 * real synthesized audio.
 */
export function estimateDurationMs(text, wordsPerMinute = DEFAULT_WORDS_PER_MINUTE) {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const minutes = words / wordsPerMinute;
  return Math.max(MIN_DURATION_MS, Math.round(minutes * 60000));
}

const SAMPLE_RATE = 8000; // Hz — kept low; this is a silent placeholder, not real audio.
const BITS_PER_SAMPLE = 16;
const NUM_CHANNELS = 1;

/**
 * Writes a real, valid, silent (all-zero-sample) PCM .wav file whose
 * duration matches `durationMs` exactly. Genuine bytes on disk, not a
 * mock — good enough for downstream tooling (Phase 8's FFmpeg mux) to
 * treat as a real audio track while this phase has no real TTS backend.
 */
export function writeSilentWavFile(filePath, durationMs) {
  const numSamples = Math.max(1, Math.round((durationMs / 1000) * SAMPLE_RATE));
  const byteRate = (SAMPLE_RATE * NUM_CHANNELS * BITS_PER_SAMPLE) / 8;
  const blockAlign = (NUM_CHANNELS * BITS_PER_SAMPLE) / 8;
  const dataSize = numSamples * blockAlign;

  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // fmt chunk size (PCM)
  header.writeUInt16LE(1, 20); // audio format: PCM
  header.writeUInt16LE(NUM_CHANNELS, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(BITS_PER_SAMPLE, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataSize, 40);

  const data = Buffer.alloc(dataSize); // all-zero = silence
  fs.writeFileSync(filePath, Buffer.concat([header, data]));
}

const DEFAULT_AUDIO_OUTPUT_DIR = path.join(
  path.dirname(new URL(import.meta.url).pathname),
  "..",
  "..",
  ".media",
  "narration",
);

/**
 * A local, fake, network-free TTS provider. Every production/test caller
 * in this package uses this instead of a real TTS API — see contracts.md,
 * Phase 7, for what a real provider implementation would need to satisfy
 * this same interface.
 */
export function createLocalTtsProvider(defaults = {}) {
  return {
    async synthesizeSpeech(text, options = {}) {
      if (typeof text !== "string" || text.trim() === "") {
        throw new TtsSynthesisError("empty_text");
      }
      const language = options.language || defaults.language;
      if (!language) {
        throw new TtsSynthesisError("missing_language");
      }
      const voice = options.voice || defaults.voice || "default";
      const outputDir = options.outputDir || defaults.outputDir || DEFAULT_AUDIO_OUTPUT_DIR;

      fs.mkdirSync(outputDir, { recursive: true });
      const durationMs = estimateDurationMs(text);
      const audioPath = path.join(outputDir, `${randomUUID()}.wav`);
      writeSilentWavFile(audioPath, durationMs);

      return { audioPath, durationMs, language, voice };
    },
  };
}

/**
 * Runs every line of a narration script (`buildNarrationScript`'s output)
 * through `provider`, producing one audio segment per line plus cumulative
 * timing (`startMs`/`endMs` on each segment, `totalDurationMs` overall).
 * This timing is what Phase 8 needs to align/mux narration onto the
 * recorded video and to build captions (per Q-005: captions inherit
 * `language` and reuse this same per-segment text/timing).
 */
export async function synthesizeNarrationAudio(script, options = {}) {
  const { provider, voice, outputDir } = options;
  const language = options.language || script.language;

  const segments = [];
  let cursorMs = 0;
  for (const line of script.lines) {
    const { audioPath, durationMs } = await provider.synthesizeSpeech(line.text, {
      language,
      voice,
      outputDir,
    });
    const startMs = cursorMs;
    const endMs = startMs + durationMs;
    segments.push({
      stepIndex: line.stepIndex,
      action: line.action,
      text: line.text,
      source: line.source,
      audioPath,
      durationMs,
      startMs,
      endMs,
    });
    cursorMs = endMs;
  }

  return { language, voice: voice || "default", totalDurationMs: cursorMs, segments };
}
