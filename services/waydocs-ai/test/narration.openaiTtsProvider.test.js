import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { createOpenAiTtsProvider } from "../src/narration/openaiTtsProvider.js";
import { probeDurationMs } from "../src/narration/audioProbe.js";
import { TtsSynthesisError, writeSilentWavFile } from "../src/narration/ttsProvider.js";

const hasFfprobe = spawnSync("ffprobe", ["-version"]).status === 0;
const API_KEY = "sk-test-SECRET-123";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "waydocs-ai-openai-tts-"));
}

function okFetch(calls) {
  return async (url, init) => {
    calls.push({ url, init });
    return new Response(Buffer.from([1, 2, 3, 4]), { status: 200 });
  };
}

test("probeDurationMs measures a real wav", { skip: !hasFfprobe && "ffprobe not installed" }, async () => {
  const dir = tmpDir();
  const wav = path.join(dir, "a.wav");
  writeSilentWavFile(wav, 1500);
  const ms = await probeDurationMs(wav);
  assert.ok(Math.abs(ms - 1500) < 50, `got ${ms}`);
});

test("durationMs comes from probe, not an estimate", async () => {
  const calls = [];
  const provider = createOpenAiTtsProvider({
    apiKey: API_KEY,
    fetchImpl: okFetch(calls),
    probe: async () => 4321,
  });
  const res = await provider.synthesizeSpeech("hi", { language: "en", outputDir: tmpDir() });
  assert.equal(res.durationMs, 4321);
  assert.ok(fs.existsSync(res.audioPath));
  assert.equal(res.language, "en");
  assert.equal(calls[0].url, "https://api.openai.com/v1/audio/speech");
});

test("voice chosen by language", async () => {
  const calls = [];
  const provider = createOpenAiTtsProvider({
    apiKey: API_KEY,
    voicesByLanguage: { vi: "v-vi" },
    fetchImpl: okFetch(calls),
    probe: async () => 1,
  });
  const res = await provider.synthesizeSpeech("xin chao", { language: "vi", outputDir: tmpDir() });
  assert.equal(JSON.parse(calls[0].init.body).voice, "v-vi");
  assert.equal(res.voice, "v-vi");
});

test("missing api key throws missing_api_key before any fetch", async () => {
  let fetched = false;
  const provider = createOpenAiTtsProvider({
    apiKey: "",
    fetchImpl: async () => {
      fetched = true;
      return new Response("x");
    },
    probe: async () => 1,
  });
  await assert.rejects(
    () => provider.synthesizeSpeech("hi", { language: "en", outputDir: tmpDir() }),
    (err) => err instanceof TtsSynthesisError && err.details.reason === "missing_api_key",
  );
  assert.equal(fetched, false);
});

test("HTTP 429 throws provider_http_error without leaking the key", async () => {
  const provider = createOpenAiTtsProvider({
    apiKey: API_KEY,
    fetchImpl: async () => new Response(`rate limited for ${API_KEY}`, { status: 429 }),
    probe: async () => 1,
  });
  await assert.rejects(
    () => provider.synthesizeSpeech("hi", { language: "en", outputDir: tmpDir() }),
    (err) => {
      assert.ok(err instanceof TtsSynthesisError);
      assert.equal(err.details.reason, "provider_http_error");
      assert.equal(err.details.status, 429);
      assert.ok(!err.message.includes(API_KEY));
      assert.ok(!JSON.stringify(err.details).includes(API_KEY));
      return true;
    },
  );
});

test("empty text and missing language are rejected", async () => {
  const provider = createOpenAiTtsProvider({ apiKey: API_KEY, fetchImpl: okFetch([]), probe: async () => 1 });
  await assert.rejects(() => provider.synthesizeSpeech(" ", { language: "en" }), (e) => e.details.reason === "empty_text");
  await assert.rejects(() => provider.synthesizeSpeech("hi", {}), (e) => e.details.reason === "missing_language");
});
