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
 * proposal is re-validated here with the plan schema, the staging allowlist
 * and the known credential refs. A refusal is never retried; schema
 * failures are retried with the zod issues fed back; safety violations
 * (non-allowlisted URL, unknown credential ref) fail closed immediately.
 *
 * The prompt carries credential ref NAMES only, never resolved values.
 */
import { ZodError } from "zod";

import { assertStagingTarget, GuardrailViolation } from "../safety/guardrails.js";
import { validateTutorialPlan } from "../tutorial/schema.js";

export const PLANNING_ERROR_REASONS = Object.freeze([
  "invalid_plan",
  "refused",
  "target_not_allowlisted",
  "unknown_credential_ref",
  "outline_not_approved",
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
    `Each step carries a short \`narration\` sentence written in the language "${language}".`,
    `Set \`language\` to "${language}".`,
    "Do not add delete, publish or payment actions unless the outline explicitly asks for them.",
  ].join("\n");

  const lines = [`Staging base URL: ${stagingBaseUrl}`, `Narration language: ${language}`, ""];
  lines.push(
    credentialRefs.length
      ? `Available credential refs (names only): ${credentialRefs.join(", ")}`
      : "Available credential refs: none",
  );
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

function assertKnownCredentialRefs(plan, credentialRefs) {
  plan.steps.forEach((step, index) => {
    if (step.action === "type" && step.credentialRef !== undefined && !credentialRefs.includes(step.credentialRef)) {
      throw new PlanningError("unknown_credential_ref", { index, credentialRef: step.credentialRef });
    }
  });
}

function assertAllowlistedTargets(plan, allowlist) {
  // The allowlist half of `assertRunGuardrails`: at planning time no fixture
  // reset has happened yet, so the run-level precondition isn't checked here.
  plan.steps.forEach((step, index) => {
    if (step.action !== "goto") return;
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
  { provider, language, stagingBaseUrl, credentialRefs = [], allowlist = [], maxAttempts = 2 } = {},
) {
  if (!provider || typeof provider.proposePlan !== "function") {
    throw new TypeError("planFromOutline requires a provider with proposePlan()");
  }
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

    assertKnownCredentialRefs(plan, credentialRefs);
    assertAllowlistedTargets(plan, allowlist);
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
