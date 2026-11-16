import test from "node:test";
import assert from "node:assert/strict";

import {
  PlanningError,
  buildPlannerPrompt,
  createFakePlanProvider,
  planFromOutline,
} from "../src/planning/planner.js";
import { AnthropicError, APIError } from "@anthropic-ai/sdk";

import { createAnthropicPlanProvider } from "../src/planning/anthropicPlanProvider.js";

const STAGING = "https://staging.example.com";

const outline = {
  generatedAt: "2026-11-16T00:00:00.000Z",
  sections: [
    {
      title: "Getting Started",
      workflows: [
        { title: "Login", sourceText: "Sign in", screen: "Login", route: "/login" },
        { title: "Dashboard overview", sourceText: "Dashboard", screen: "Dashboard", route: "/dashboard" },
      ],
    },
  ],
  misses: [],
  stats: { seedCount: 2, matchedCount: 2, missCount: 0 },
};

function validPlan(overrides = {}) {
  return {
    title: "Getting Started",
    language: "vi",
    steps: [
      { action: "goto", url: `${STAGING}/login`, narration: "Mở trang đăng nhập." },
      { action: "type", target: "Password", credentialRef: "ADMIN_PASSWORD", narration: "Nhập mật khẩu." },
      { action: "click", target: "Sign in", narration: "Bấm đăng nhập." },
    ],
    ...overrides,
  };
}

function baseOptions(provider, extra = {}) {
  return {
    provider,
    language: "vi",
    stagingBaseUrl: STAGING,
    credentialRefs: ["ADMIN_PASSWORD"],
    allowlist: ["staging.example.com"],
    ...extra,
  };
}

test("prompt contains workflows, routes and credential ref names only", () => {
  const previous = process.env.WAYDOCS_AI_CREDENTIAL_ADMIN_PASSWORD;
  process.env.WAYDOCS_AI_CREDENTIAL_ADMIN_PASSWORD = "s3cret";
  try {
    const { system, prompt } = buildPlannerPrompt(outline, {
      language: "vi",
      stagingBaseUrl: STAGING,
      credentialRefs: ["ADMIN_PASSWORD"],
    });
    for (const workflow of outline.sections[0].workflows) {
      assert.ok(prompt.includes(workflow.title), `prompt should include ${workflow.title}`);
      assert.ok(prompt.includes(workflow.route), `prompt should include ${workflow.route}`);
      assert.ok(prompt.includes(workflow.sourceText), `prompt should include ${workflow.sourceText}`);
    }
    assert.ok(prompt.includes(STAGING));
    assert.ok(prompt.includes("ADMIN_PASSWORD"));
    assert.ok(!prompt.includes("s3cret"));
    assert.ok(!system.includes("s3cret"));
    assert.match(system, /goto/);
    assert.match(system, /click/);
    assert.match(system, /type/);
  } finally {
    if (previous === undefined) delete process.env.WAYDOCS_AI_CREDENTIAL_ADMIN_PASSWORD;
    else process.env.WAYDOCS_AI_CREDENTIAL_ADMIN_PASSWORD = previous;
  }
});

test("returns a validated plan on the first valid response", async () => {
  const provider = createFakePlanProvider([validPlan()]);
  const plan = await planFromOutline(outline, baseOptions(provider));
  assert.equal(plan.schemaVersion, 1);
  assert.equal(plan.steps.length, 3);
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls[0].feedback, undefined);
});

test("retries once with zod errors as feedback", async () => {
  const provider = createFakePlanProvider([validPlan({ steps: [] }), validPlan()]);
  const plan = await planFromOutline(outline, baseOptions(provider));
  assert.equal(plan.steps.length, 3);
  assert.equal(provider.calls.length, 2);
  assert.match(provider.calls[1].feedback, /steps/);
});

test("gives up after maxAttempts", async () => {
  const provider = createFakePlanProvider([validPlan({ steps: [] }), validPlan({ steps: [] })]);
  await assert.rejects(planFromOutline(outline, baseOptions(provider)), (err) => {
    assert.ok(err instanceof PlanningError);
    assert.equal(err.reason, "invalid_plan");
    return true;
  });
  assert.equal(provider.calls.length, 2);
});

test("an invalid (max_tokens) attempt counts against maxAttempts", async () => {
  const provider = createFakePlanProvider([{ invalid: "truncated at max_tokens" }, validPlan()]);
  const plan = await planFromOutline(outline, baseOptions(provider));
  assert.equal(plan.steps.length, 3);
  assert.match(provider.calls[1].feedback, /max_tokens/);
});

test("refusal is not retried", async () => {
  const provider = createFakePlanProvider([{ refusal: "x" }]);
  await assert.rejects(planFromOutline(outline, baseOptions(provider)), (err) => {
    assert.ok(err instanceof PlanningError);
    assert.equal(err.reason, "refused");
    return true;
  });
  assert.equal(provider.calls.length, 1);
});

test("rejects non-allowlisted goto", async () => {
  const plan = validPlan();
  plan.steps[0] = { action: "goto", url: "https://evil.example.com/login" };
  const provider = createFakePlanProvider([plan]);
  await assert.rejects(planFromOutline(outline, baseOptions(provider)), (err) => {
    assert.ok(err instanceof PlanningError);
    assert.equal(err.reason, "target_not_allowlisted");
    return true;
  });
});

test("rejects unknown credentialRef", async () => {
  const plan = validPlan();
  plan.steps[1] = { action: "type", target: "Password", credentialRef: "ROOT_KEY" };
  const provider = createFakePlanProvider([plan]);
  await assert.rejects(planFromOutline(outline, baseOptions(provider)), (err) => {
    assert.ok(err instanceof PlanningError);
    assert.equal(err.reason, "unknown_credential_ref");
    return true;
  });
});

test("planned language is forced to the run language", async () => {
  const provider = createFakePlanProvider([validPlan({ language: "en" })]);
  const plan = await planFromOutline(outline, baseOptions(provider, { language: "vi" }));
  assert.equal(plan.language, "vi");
});

// --- Anthropic provider (injected fake client; never touches the network) ---

function fakeClient(response) {
  const calls = [];
  return {
    calls,
    beta: {
      messages: {
        async parse(params) {
          calls.push(params);
          if (response instanceof Error) throw response;
          return response;
        },
      },
    },
  };
}

test("anthropic provider sends structured-output request with fallbacks and returns the parsed plan", async () => {
  const client = fakeClient({ stop_reason: "end_turn", parsed_output: validPlan(), content: [] });
  const provider = createAnthropicPlanProvider({ client });
  const result = await provider.proposePlan({ system: "SYS", prompt: "PROMPT", feedback: "fix steps" });

  assert.deepEqual(result, { plan: validPlan() });
  const params = client.calls[0];
  assert.equal(params.model, "claude-opus-5-5");
  assert.equal(params.max_tokens, 16000);
  assert.equal(params.system, "SYS");
  assert.equal(params.output_config.effort, "medium");
  assert.ok(params.output_config.format, "structured output format must be set");
  assert.deepEqual(params.betas, ["server-side-fallback-2026-07-01"]);
  assert.equal(params.fallbacks, "default");
  assert.equal(params.thinking, undefined);
  assert.equal(params.tool_choice, undefined);
  assert.match(JSON.stringify(params.messages), /PROMPT/);
  assert.match(JSON.stringify(params.messages), /fix steps/);
});

test("anthropic provider maps a refusal before reading content", async () => {
  const client = fakeClient({ stop_reason: "refusal", stop_details: { category: "cyber" }, content: [] });
  const result = await createAnthropicPlanProvider({ client }).proposePlan({ system: "S", prompt: "P" });
  assert.deepEqual(result, { refusal: "cyber" });

  const bare = fakeClient({ stop_reason: "refusal", content: [] });
  assert.deepEqual(await createAnthropicPlanProvider({ client: bare }).proposePlan({ system: "S", prompt: "P" }), {
    refusal: "refused",
  });
});

test("anthropic provider treats max_tokens and unparseable output as invalid attempts", async () => {
  const truncated = fakeClient({ stop_reason: "max_tokens", parsed_output: null, content: [] });
  const r1 = await createAnthropicPlanProvider({ client: truncated }).proposePlan({ system: "S", prompt: "P" });
  assert.match(r1.invalid, /max_tokens/);

  const unparseable = fakeClient(new AnthropicError("Failed to parse structured output: boom"));
  const r2 = await createAnthropicPlanProvider({ client: unparseable }).proposePlan({ system: "S", prompt: "P" });
  assert.match(r2.invalid, /parse/);
});

test("anthropic provider propagates API errors instead of masking them as invalid attempts", async () => {
  const client = fakeClient(new APIError(500, { type: "error" }, "server error", new Headers()));
  await assert.rejects(createAnthropicPlanProvider({ client }).proposePlan({ system: "S", prompt: "P" }), APIError);
});
