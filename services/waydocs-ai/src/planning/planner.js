/**
 * LLM planner: turns a human-approved outline (from `generateOutline`) into
 * a concrete tutorial-plan.json (goto/click/type steps).
 *
 * The LLM is reached through a duck-typed `PlanProvider`:
 *   proposePlan({ system, prompt, feedback? })
 *     -> Promise<{ plan } | { refusal } | { invalid }>
 * `{ invalid }` is an attempt the provider itself could not turn into a plan
 * (e.g. truncated at `max_tokens`); it counts against `maxAttempts`.
 *
 * Whatever the provider guarantees (structured outputs, etc.), every
 * proposal is re-validated here with the plan schema, the staging origin +
 * allowlist and the credential bindings. A refusal is never retried; schema
 * failures are retried with the zod issues fed back; safety violations
 * (off-origin / non-allowlisted URL, unknown credential ref, credential typed
 * into a field it isn't bound to) fail closed immediately.
 *
 * `credentialRefs` is `[{ ref, allowedTargets: string[] }]`: each credential
 * may only be typed into one of its allowed targets (exact match after trim).
 * The prompt carries credential ref NAMES and their targets only, never
 * resolved values.
 */
import { ZodError } from "zod";

import { assertStagingTarget, GuardrailViolation, loadStagingAllowlist } from "../safety/guardrails.js";
import { validateTutorialPlan } from "../tutorial/schema.js";

export const PLANNING_ERROR_REASONS = Object.freeze([
  "invalid_plan",
  "refused",
  "target_not_allowlisted",
  "unknown_credential_ref",
  "credential_target_not_allowed",
  "outline_not_approved",
  "invalid_config",
]);

export class PlanningError extends Error {
  constructor(reason, details = {}) {
    super(reason);
    this.name = "PlanningError";
    this.reason = reason;
    this.details = { reason, ...details };
  }
}

function joinUrl(base, route) {
  if (!route) return base;
  return `${String(base).replace(/\/+$/, "")}/${String(route).replace(/^\/+/, "")}`;
}

/** Builds the system + user prompt for the planner LLM. */
export function buildPlannerPrompt(outline, { language, stagingBaseUrl, credentialRefs = [] } = {}) {
  const system = [
    "You turn an approved tutorial outline into a tutorial plan that a Playwright runner replays against a staging site.",
    "Return a JSON object: { title, language, steps }.",
    'Each step has an `action` that is exactly one of: "goto", "click", "type".',
    "- goto: requires `url`. URLs are always the staging base URL + the workflow's route; never invent other hosts.",
    "- click: requires `target`, the visible text of the element, taken from the workflow's sourceText.",
    "- type: requires `target` (the visible label/text of the field, from the workflow's sourceText) and exactly one of `value` or `credentialRef`.",
    "  For any secret (password, token, key) use `credentialRef` with one of the listed credential ref names; never write a secret literally.",
    `Every step must have a non-empty \`narration\`: a short sentence written in the language "${language}".`,
    `Set \`language\` to "${language}".`,
    "Do not add delete, publish or payment actions unless the outline explicitly asks for them.",
  ].join("\n");

  const lines = [`Staging base URL: ${stagingBaseUrl}`, `Narration language: ${language}`, ""];
  if (credentialRefs.length) {
    lines.push("Available credential refs (names only; each may only be typed into its allowed targets):");
    for (const { ref, allowedTargets } of credentialRefs) {
      lines.push(`  - ${ref}: allowed targets ${allowedTargets.map((t) => JSON.stringify(t)).join(", ")}`);
    }
  } else {
    lines.push("Available credential refs: none");
  }
  lines.push("", "Outline:");
  for (const section of (outline && outline.sections) || []) {
    lines.push(`Section: ${section.title}`);
    for (const workflow of section.workflows || []) {
      lines.push(`  - Workflow: ${workflow.title}`);
      lines.push(`    sourceText: ${JSON.stringify(workflow.sourceText ?? "")}`);
      if (workflow.screen) lines.push(`    screen: ${workflow.screen}`);
      if (workflow.route) {
        lines.push(`    route: ${workflow.route}`);
        lines.push(`    url: ${joinUrl(stagingBaseUrl, workflow.route)}`);
      }
    }
  }

  return { system, prompt: lines.join("\n") };
}

function formatZodIssues(err) {
  return err.issues
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "(root)"}: ${issue.message}`)
    .join("\n");
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

// A language code is at least 2 characters ("vi", "en", "pt-BR").
function isLanguageCode(value) {
  return typeof value === "string" && value.trim().length >= 2;
}

function validateConfig({ language, stagingBaseUrl, credentialRefs }) {
  if (!isLanguageCode(language)) {
    throw new PlanningError("invalid_config", { field: "language" });
  }
  let origin;
  try {
    const base = new URL(stagingBaseUrl);
    if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error("not http(s)");
    origin = base.origin;
  } catch {
    throw new PlanningError("invalid_config", { field: "stagingBaseUrl" });
  }
  if (!Array.isArray(credentialRefs)) {
    throw new PlanningError("invalid_config", { field: "credentialRefs" });
  }
  credentialRefs.forEach((entry, index) => {
    const valid =
      entry &&
      typeof entry === "object" &&
      isNonEmptyString(entry.ref) &&
      Array.isArray(entry.allowedTargets) &&
      entry.allowedTargets.length > 0 &&
      entry.allowedTargets.every(isNonEmptyString);
    if (!valid) throw new PlanningError("invalid_config", { field: "credentialRefs", index });
  });
  return origin;
}

function assertCredentialBindings(plan, credentialRefs) {
  plan.steps.forEach((step, index) => {
    if (step.action !== "type" || step.credentialRef === undefined) return;
    const binding = credentialRefs.find((entry) => entry.ref === step.credentialRef);
    if (!binding) {
      throw new PlanningError("unknown_credential_ref", { index, credentialRef: step.credentialRef });
    }
    const target = step.target.trim();
    if (!binding.allowedTargets.some((allowed) => allowed.trim() === target)) {
      throw new PlanningError("credential_target_not_allowed", {
        index,
        credentialRef: step.credentialRef,
        target: step.target,
      });
    }
  });
}

function assertAllowedTargets(plan, { origin, allowlist }) {
  plan.steps.forEach((step, index) => {
    if (step.action !== "goto") return;
    let url;
    try {
      url = new URL(step.url);
    } catch {
      throw new PlanningError("target_not_allowlisted", { index, url: step.url });
    }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== origin) {
      throw new PlanningError("target_not_allowlisted", { index, url: step.url, expectedOrigin: origin });
    }
    // The allowlist half of `assertRunGuardrails`: at planning time no fixture
    // reset has happened yet, so the run-level precondition isn't checked here.
    try {
      assertStagingTarget(step.url, allowlist);
    } catch (err) {
      if (err instanceof GuardrailViolation) {
        throw new PlanningError("target_not_allowlisted", { index, url: step.url });
      }
      throw err;
    }
  });
}

/**
 * Asks `provider` for a plan, re-validates it, and returns the validated
 * (zod-normalized) plan. Throws PlanningError.
 */
export async function planFromOutline(
  outline,
  { provider, language, stagingBaseUrl, credentialRefs = [], allowlist, maxAttempts = 2 } = {},
) {
  if (!provider || typeof provider.proposePlan !== "function") {
    throw new TypeError("planFromOutline requires a provider with proposePlan()");
  }
  const origin = validateConfig({ language, stagingBaseUrl, credentialRefs });
  const resolvedAllowlist = loadStagingAllowlist({ allowlist });
  const { system, prompt } = buildPlannerPrompt(outline, { language, stagingBaseUrl, credentialRefs });

  let feedback;
  let lastProblem = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await provider.proposePlan(feedback === undefined ? { system, prompt } : { system, prompt, feedback });

    if (response && typeof response.refusal === "string") {
      throw new PlanningError("refused", { category: response.refusal, attempt });
    }

    if (!response || response.invalid !== undefined || !response.plan || typeof response.plan !== "object") {
      lastProblem = (response && response.invalid) || "provider returned no plan object";
      feedback = `Your previous response was not a usable plan: ${lastProblem}`;
      continue;
    }

    let plan;
    try {
      plan = validateTutorialPlan({ ...response.plan, language });
    } catch (err) {
      if (!(err instanceof ZodError)) throw err;
      lastProblem = formatZodIssues(err);
      feedback = `Your previous plan failed validation. Fix these issues:\n${lastProblem}`;
      continue;
    }

    assertCredentialBindings(plan, credentialRefs);
    assertAllowedTargets(plan, { origin, allowlist: resolvedAllowlist });
    return plan;
  }

  throw new PlanningError("invalid_plan", { attempts: maxAttempts, lastProblem });
}

/** In-memory PlanProvider for tests: replies with `responses` in order and records calls on `.calls`. */
export function createFakePlanProvider(responses = []) {
  const queue = [...responses];
  const calls = [];
  return {
    calls,
    async proposePlan(request) {
      calls.push(request);
      if (queue.length === 0) throw new Error("fake plan provider: no responses left");
      const next = queue.shift();
      if (next && (typeof next.refusal === "string" || next.invalid !== undefined)) return next;
      return { plan: structuredClone(next) };
    },
  };
}
