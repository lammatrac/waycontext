/**
 * Builds the real PipelineDeps for `advanceRun` from environment variables.
 * Validates all configuration before connecting to anything, and names a bad
 * or missing variable in its error without ever echoing its value.
 */
import { createAnthropicPlanProvider, DEFAULT_PLAN_MODEL } from "../planning/anthropicPlanProvider.js";
import { createOpenAiTtsProvider as defaultCreateOpenAiTtsProvider } from "../narration/openaiTtsProvider.js";
import { createLocalTtsProvider } from "../narration/ttsProvider.js";
import { createShellResetRunner } from "../safety/fixtureReset.js";
import { isStagingUrl } from "../safety/guardrails.js";
import { createEnvCredentialStore, isValidCredentialRef } from "../secrets/credentialStore.js";
import { createWayContextClient as defaultCreateWayContextClient } from "../waycontext/mcpClient.js";

export class PipelineConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "PipelineConfigError";
  }
}

const TTS_PROVIDERS = Object.freeze(["local", "openai"]);
const DEFAULT_WAYCONTEXT_COMMAND = "waycontext-mcp";

function isSet(value) {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * Parses `WAYDOCS_AI_CREDENTIAL_REFS` ("REF=Target A|Target B,REF2=Target C")
 * into `[{ ref, allowedTargets }]`. Unset/empty means `[]`. A ref with no
 * targets, an invalid ref name, or a duplicate ref is a config error; errors
 * identify the entry by position only.
 */
export function parseCredentialRefs(str) {
  if (!isSet(str)) return [];
  const seen = new Set();
  const refs = [];
  str.split(",").forEach((rawEntry, index) => {
    const entry = rawEntry.trim();
    if (!entry) return;
    // Positions count every comma-separated entry, empty ones included, so they
    // match what the operator sees in the variable.
    const position = index + 1;
    const eq = entry.indexOf("=");
    if (eq === -1) {
      throw new PipelineConfigError(
        `WAYDOCS_AI_CREDENTIAL_REFS entry ${position} is missing '=' (expected REF=Target A|Target B)`,
      );
    }
    const ref = entry.slice(0, eq).trim();
    if (!isValidCredentialRef(ref)) {
      throw new PipelineConfigError(
        `WAYDOCS_AI_CREDENTIAL_REFS entry ${position} has an invalid ref name (expected ^[A-Z][A-Z0-9_]*$)`,
      );
    }
    if (seen.has(ref)) {
      throw new PipelineConfigError(`WAYDOCS_AI_CREDENTIAL_REFS entry ${position} is a duplicate ref`);
    }
    seen.add(ref);
    const allowedTargets = entry
      .slice(eq + 1)
      .split("|")
      .map((target) => target.trim())
      .filter(Boolean);
    if (allowedTargets.length === 0) {
      throw new PipelineConfigError(`WAYDOCS_AI_CREDENTIAL_REFS entry ${position} has no allowed targets`);
    }
    refs.push({ ref, allowedTargets });
  });
  return refs;
}

/**
 * Parses `WAYDOCS_AI_TTS_VOICES` ("vi=nova,en=alloy") into
 * `{ [language]: voice }`. Unset/empty means `{}`. A malformed or duplicate
 * entry is a config error identified by position only.
 */
export function parseTtsVoices(str) {
  if (!isSet(str)) return {};
  const voices = {};
  str.split(",").forEach((rawEntry, index) => {
    const entry = rawEntry.trim();
    if (!entry) return;
    const position = index + 1;
    const eq = entry.indexOf("=");
    const language = eq === -1 ? "" : entry.slice(0, eq).trim();
    const voice = eq === -1 ? "" : entry.slice(eq + 1).trim();
    if (!language || !voice) {
      throw new PipelineConfigError(`WAYDOCS_AI_TTS_VOICES entry ${position} is malformed (expected LANG=VOICE)`);
    }
    if (Object.hasOwn(voices, language)) {
      throw new PipelineConfigError(`WAYDOCS_AI_TTS_VOICES entry ${position} is a duplicate language`);
    }
    voices[language] = voice;
  });
  return voices;
}

function parseArgs(str) {
  return isSet(str) ? str.trim().split(/\s+/) : [];
}

function parseAllowlist(str) {
  if (!isSet(str)) return [];
  return str
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * `env` defaults to `process.env`. `factories` lets callers replace the
 * WayContext connection, the plan and OpenAI TTS providers, and the fixture
 * reset runner:
 * `{ createWayContextClient?, createPlanProvider?, createOpenAiTtsProvider?, fixtureResetRunner? }`.
 * Without a `fixtureResetRunner`, `WAYDOCS_AI_FIXTURE_RESET_CMD` is required
 * (Q-008: no execution without a fixture reset).
 * Returns PipelineDeps plus `close()`, which closes the WayContext client and
 * swallows close errors.
 */
export async function createPipelineDeps(env = process.env, factories = {}) {
  const {
    createWayContextClient = defaultCreateWayContextClient,
    createPlanProvider = createAnthropicPlanProvider,
    createOpenAiTtsProvider = defaultCreateOpenAiTtsProvider,
    fixtureResetRunner,
  } = factories;

  const ttsProviderName = isSet(env.WAYDOCS_AI_TTS_PROVIDER) ? env.WAYDOCS_AI_TTS_PROVIDER.trim() : "local";

  const required = ["WAYDOCS_AI_WAYCONTEXT_PROJECT", "WAYDOCS_AI_STAGING_BASE_URL"];
  if (ttsProviderName === "openai") required.push("OPENAI_API_KEY");
  if (!fixtureResetRunner) required.push("WAYDOCS_AI_FIXTURE_RESET_CMD");
  const missing = required.filter((name) => !isSet(env[name]));
  if (missing.length) {
    throw new PipelineConfigError(`missing required environment variable(s): ${missing.join(", ")}`);
  }

  if (!TTS_PROVIDERS.includes(ttsProviderName)) {
    throw new PipelineConfigError(`WAYDOCS_AI_TTS_PROVIDER must be one of: ${TTS_PROVIDERS.join(", ")}`);
  }
  const stagingBaseUrl = env.WAYDOCS_AI_STAGING_BASE_URL.trim();
  if (!isHttpUrl(stagingBaseUrl)) {
    throw new PipelineConfigError("WAYDOCS_AI_STAGING_BASE_URL must be an absolute http(s) URL");
  }
  const credentialRefs = parseCredentialRefs(env.WAYDOCS_AI_CREDENTIAL_REFS);
  const allowlist = parseAllowlist(env.WAYDOCS_AI_STAGING_ALLOWLIST);
  if (allowlist.length === 0) {
    throw new PipelineConfigError(
      "WAYDOCS_AI_STAGING_ALLOWLIST must list at least one staging host (comma-separated); nothing can run without it",
    );
  }
  if (!isStagingUrl(stagingBaseUrl, allowlist)) {
    throw new PipelineConfigError(
      "WAYDOCS_AI_STAGING_BASE_URL's host is not on WAYDOCS_AI_STAGING_ALLOWLIST; the planner could only produce refused targets",
    );
  }
  const ttsVoices = parseTtsVoices(env.WAYDOCS_AI_TTS_VOICES);

  const planProvider = createPlanProvider({
    model: isSet(env.WAYDOCS_AI_PLANNER_MODEL) ? env.WAYDOCS_AI_PLANNER_MODEL.trim() : DEFAULT_PLAN_MODEL,
  });
  const ttsProvider =
    ttsProviderName === "openai"
      ? createOpenAiTtsProvider({
          apiKey: env.OPENAI_API_KEY,
          ...(isSet(env.WAYDOCS_AI_TTS_MODEL) ? { model: env.WAYDOCS_AI_TTS_MODEL.trim() } : {}),
          ...(isSet(env.WAYDOCS_AI_TTS_VOICE) ? { defaultVoice: env.WAYDOCS_AI_TTS_VOICE.trim() } : {}),
          voicesByLanguage: ttsVoices,
        })
      : createLocalTtsProvider();

  // Connect last, so a config error never leaves a spawned server behind.
  const wayContext = await createWayContextClient({
    project: env.WAYDOCS_AI_WAYCONTEXT_PROJECT.trim(),
    command: isSet(env.WAYDOCS_AI_WAYCONTEXT_CMD) ? env.WAYDOCS_AI_WAYCONTEXT_CMD.trim() : DEFAULT_WAYCONTEXT_COMMAND,
    // Optional, whitespace-separated (no quoting): e.g. a script path for `node`.
    args: parseArgs(env.WAYDOCS_AI_WAYCONTEXT_ARGS),
  });

  return {
    wayContext,
    planProvider,
    ttsProvider,
    allowlist,
    credentialStore: createEnvCredentialStore(env),
    stagingBaseUrl,
    credentialRefs,
    language: isSet(env.WAYDOCS_AI_LANGUAGE) ? env.WAYDOCS_AI_LANGUAGE.trim() : undefined,
    runsDir: isSet(env.WAYDOCS_AI_RUNS_DIR) ? env.WAYDOCS_AI_RUNS_DIR.trim() : undefined,
    mediaDir: isSet(env.WAYDOCS_AI_MEDIA_DIR) ? env.WAYDOCS_AI_MEDIA_DIR.trim() : undefined,
    fixtureResetRunner: fixtureResetRunner ?? createShellResetRunner(env.WAYDOCS_AI_FIXTURE_RESET_CMD),
    async close() {
      try {
        await wayContext.close();
      } catch {
        // Closing is best-effort; the pipeline's own result is what matters.
      }
    },
  };
}
