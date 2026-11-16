/**
 * Real OpenAI TTS provider, a drop-in for `createLocalTtsProvider`
 * (contracts.md, Phase 7). Durations are measured with ffprobe.
 * The API key is read by name from OPENAI_API_KEY and is never included in
 * errors or logs.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { TtsSynthesisError } from "./ttsProvider.js";
import { probeDurationMs } from "./audioProbe.js";

export const OPENAI_TTS_ENDPOINT = "https://api.openai.com/v1/audio/speech";
// Names unverified against live OpenAI docs; both are overridable.
export const DEFAULT_OPENAI_TTS_MODEL = "gpt-4o-mini-tts";
export const DEFAULT_OPENAI_TTS_VOICE = "alloy";

const DEFAULT_OUTPUT_DIR = path.join(
  path.dirname(new URL(import.meta.url).pathname),
  "..",
  "..",
  ".media",
  "narration",
);

export function createOpenAiTtsProvider({
  apiKey = process.env.OPENAI_API_KEY,
  model = DEFAULT_OPENAI_TTS_MODEL,
  voicesByLanguage = {},
  defaultVoice = DEFAULT_OPENAI_TTS_VOICE,
  fetchImpl = globalThis.fetch,
  probe = probeDurationMs,
  outputDir: defaultOutputDir,
} = {}) {
  return {
    async synthesizeSpeech(text, options = {}) {
      if (typeof text !== "string" || text.trim() === "") {
        throw new TtsSynthesisError("empty_text");
      }
      const language = options.language;
      if (!language) {
        throw new TtsSynthesisError("missing_language");
      }
      if (!apiKey) {
        throw new TtsSynthesisError("missing_api_key");
      }
      const voice = options.voice || voicesByLanguage[language] || defaultVoice;
      const outputDir = options.outputDir || defaultOutputDir || DEFAULT_OUTPUT_DIR;

      let response;
      try {
        response = await fetchImpl(OPENAI_TTS_ENDPOINT, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ model, voice, input: text, response_format: "mp3" }),
        });
      } catch (err) {
        throw new TtsSynthesisError("provider_network_error", { cause: err?.name || "Error" });
      }
      if (!response.ok) {
        throw new TtsSynthesisError("provider_http_error", { status: response.status });
      }

      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length === 0) {
        throw new TtsSynthesisError("empty_audio");
      }
      fs.mkdirSync(outputDir, { recursive: true });
      const audioPath = path.join(outputDir, `${randomUUID()}.mp3`);
      fs.writeFileSync(audioPath, bytes);

      const durationMs = await probe(audioPath);
      return { audioPath, durationMs, language, voice };
    },
  };
}
