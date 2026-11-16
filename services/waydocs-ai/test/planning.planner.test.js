import test from "node:test";
import assert from "node:assert/strict";

import {
  PlanningError,
  buildPlannerPrompt,
  createFakePlanProvider,
  planFromOutline,
} from "../src/planning/planner.js";
import { APIError } from "@anthropic-ai/sdk";

import { createAnthropicPlanProvider } from "../src/planning/anthropicPlanProvider.js";

const STAGING = "https://staging.example.com";
const CREDENTIAL_REFS = [{ ref: "ADMIN_PASSWORD", allowedTargets: ["Password"] }];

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
    credentialRefs: CREDENTIAL_REFS,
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
      credentialRefs: CREDENTIAL_REFS,
    });
    for (const workflow of outline.sections[0].workflows) {
      assert.ok(prompt.includes(workflow.title), `prompt should include ${workflow.title}`);
      assert.ok(prompt.includes(workflow.route), `prompt should include ${workflow.route}`);
      assert.ok(prompt.includes(workflow.sourceText), `prompt should include ${workflow.sourceText}`);
    }
    assert.ok(prompt.includes(STAGING));
    assert.ok(prompt.includes("ADMIN_PASSWORD"));
    assert.match(prompt, /ADMIN_PASSWORD.*Password/, "each ref is listed with its allowed targets");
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

test("type with credential into a non-allowed target is rejected", async () => {
  const plan = validPlan();
  plan.steps[1] = { action: "type", target: "Search", credentialRef: "ADMIN_PASSWORD" };
  const provider = createFakePlanProvider([plan, validPlan()]);
  await assert.rejects(planFromOutline(outline, baseOptions(provider)), (err) => {
    assert.ok(err instanceof PlanningError);
    assert.equal(err.reason, "credential_target_not_allowed");
    return true;
  });
  assert.equal(provider.calls.length, 1, "not retried");
});

test("credential target match is exact after trim", async () => {
  const plan = validPlan();
  plan.steps[1] = { action: "type", target: "  Password ", credentialRef: "ADMIN_PASSWORD" };
  const result = await planFromOutline(outline, baseOptions(createFakePlanProvider([plan])));
  assert.equal(result.steps[1].credentialRef, "ADMIN_PASSWORD");
});

test("goto to a different origin with an allowlisted hostname but another scheme/port is rejected", async () => {
  for (const url of ["http://staging.example.com/login", "https://staging.example.com:8443/login"]) {
    const plan = validPlan();
    plan.steps[0] = { action: "goto", url };
    await assert.rejects(planFromOutline(outline, baseOptions(createFakePlanProvider([plan]))), (err) => {
      assert.equal(err.reason, "target_not_allowlisted", url);
      return true;
    });
  }
});

test("javascript: or file: URL is rejected", async () => {
  for (const url of ["javascript:alert(1)", "file:///etc/passwd"]) {
    const plan = validPlan();
    plan.steps[0] = { action: "goto", url };
    await assert.rejects(planFromOutline(outline, baseOptions(createFakePlanProvider([plan]))), (err) => {
      assert.equal(err.reason, "target_not_allowlisted", url);
      return true;
    });
  }
});

test("invalid config is rejected up front without calling the provider", async () => {
  const bad = [
    { credentialRefs: ["ADMIN_PASSWORD"] },
    { credentialRefs: [{ ref: "ADMIN_PASSWORD", allowedTargets: [] }] },
    { credentialRefs: [{ ref: "", allowedTargets: ["Password"] }] },
    { credentialRefs: "ADMIN_PASSWORD" },
    { language: "" },
    { language: undefined },
    { language: "x" },
    { language: " v " },
    { stagingBaseUrl: "not a url" },
  ];
  for (const extra of bad) {
    const provider = createFakePlanProvider([validPlan()]);
    await assert.rejects(planFromOutline(outline, baseOptions(provider, extra)), (err) => {
      assert.ok(err instanceof PlanningError, JSON.stringify(extra));
      assert.equal(err.reason, "invalid_config", JSON.stringify(extra));
      return true;
    });
    assert.equal(provider.calls.length, 0);
  }
});

test("allowlist falls back to WAYDOCS_AI_STAGING_ALLOWLIST when not given", async () => {
  const previous = process.env.WAYDOCS_AI_STAGING_ALLOWLIST;
  process.env.WAYDOCS_AI_STAGING_ALLOWLIST = "staging.example.com";
  try {
    const plan = await planFromOutline(outline, baseOptions(createFakePlanProvider([validPlan()]), { allowlist: undefined }));
    assert.equal(plan.steps.length, 3);
    delete process.env.WAYDOCS_AI_STAGING_ALLOWLIST;
    await assert.rejects(
      planFromOutline(outline, baseOptions(createFakePlanProvider([validPlan()]), { allowlist: undefined })),
      (err) => err.reason === "target_not_allowlisted",
    );
  } finally {
    if (previous === undefined) delete process.env.WAYDOCS_AI_STAGING_ALLOWLIST;
    else process.env.WAYDOCS_AI_STAGING_ALLOWLIST = previous;
  }
});

// --- Anthropic provider (injected fake client; never touches the network) ---

function fakeClient(response) {
  const calls = [];
  return {
    calls,
    beta: {
      messages: {
        async create(params) {
          calls.push(params);
          if (response instanceof Error) throw response;
          return response;
        },
      },
    },
  };
}

function textResponse(stop_reason, text, extra = {}) {
  return { stop_reason, content: [{ type: "text", text }], ...extra };
}

test("anthropic provider sends a structured-output request with fallbacks and returns the parsed plan", async () => {
  const client = fakeClient(textResponse("end_turn", JSON.stringify(validPlan())));
  const provider = createAnthropicPlanProvider({ client });
  const result = await provider.proposePlan({ system: "SYS", prompt: "PROMPT", feedback: "fix steps" });

  assert.deepEqual(result, { plan: validPlan() });
  const params = client.calls[0];
  assert.equal(params.model, "claude-opus-5-5");
  assert.equal(params.max_tokens, 16000);
  assert.equal(params.system, "SYS");
  assert.equal(params.output_config.effort, "medium");
  assert.equal(params.output_config.format.type, "json_schema");
  assert.equal(params.output_config.format.schema.type, "object");
  assert.deepEqual(params.betas, ["server-side-fallback-2026-07-01"]);
  assert.equal(params.fallbacks, "default");
  assert.equal(params.thinking, undefined);
  assert.equal(params.tool_choice, undefined);
  assert.match(JSON.stringify(params.messages), /PROMPT/);
  assert.match(JSON.stringify(params.messages), /fix steps/);
});

test("anthropic provider model: explicit option > WAYDOCS_AI_PLANNER_MODEL > default", async () => {
  const previous = process.env.WAYDOCS_AI_PLANNER_MODEL;
  process.env.WAYDOCS_AI_PLANNER_MODEL = "claude-env-model";
  try {
    const fromEnv = fakeClient(textResponse("end_turn", JSON.stringify(validPlan())));
    await createAnthropicPlanProvider({ client: fromEnv }).proposePlan({ system: "S", prompt: "P" });
    assert.equal(fromEnv.calls[0].model, "claude-env-model");

    const explicit = fakeClient(textResponse("end_turn", JSON.stringify(validPlan())));
    await createAnthropicPlanProvider({ client: explicit, model: "claude-explicit" }).proposePlan({ system: "S", prompt: "P" });
    assert.equal(explicit.calls[0].model, "claude-explicit");
  } finally {
    if (previous === undefined) delete process.env.WAYDOCS_AI_PLANNER_MODEL;
    else process.env.WAYDOCS_AI_PLANNER_MODEL = previous;
  }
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

test("a refusal carrying a non-JSON text block is a refusal, and the planner calls once", async () => {
  const client = fakeClient(textResponse("refusal", "I can't help with that.", { stop_details: { category: "cyber" } }));
  const provider = createAnthropicPlanProvider({ client });
  assert.deepEqual(await provider.proposePlan({ system: "S", prompt: "P" }), { refusal: "cyber" });

  const client2 = fakeClient(textResponse("refusal", "I can't help with that."));
  await assert.rejects(
    planFromOutline(outline, baseOptions(createAnthropicPlanProvider({ client: client2 }))),
    (err) => err instanceof PlanningError && err.reason === "refused",
  );
  assert.equal(client2.calls.length, 1);
});

test("anthropic provider treats max_tokens (even with partial text) as an invalid attempt", async () => {
  const truncated = fakeClient(textResponse("max_tokens", '{"title": "Getting St'));
  const r1 = await createAnthropicPlanProvider({ client: truncated }).proposePlan({ system: "S", prompt: "P" });
  assert.match(r1.invalid, /max_tokens/);
});

test("anthropic provider reports non-JSON and schema-mismatched output as readable invalid text", async () => {
  const notJson = fakeClient(textResponse("end_turn", "not json"));
  const r1 = await createAnthropicPlanProvider({ client: notJson }).proposePlan({ system: "S", prompt: "P" });
  assert.match(r1.invalid, /JSON/);

  const wrongShape = fakeClient(textResponse("end_turn", JSON.stringify({ title: "t", language: "vi", steps: [{ action: "jump" }] })));
  const r2 = await createAnthropicPlanProvider({ client: wrongShape }).proposePlan({ system: "S", prompt: "P" });
  assert.match(r2.invalid, /steps\.0/);
  assert.doesNotMatch(r2.invalid, /\[object Object\]/);

  const noText = fakeClient({ stop_reason: "end_turn", content: [] });
  const r3 = await createAnthropicPlanProvider({ client: noText }).proposePlan({ system: "S", prompt: "P" });
  assert.match(r3.invalid, /text/);
});

test("anthropic provider propagates API errors instead of masking them as invalid attempts", async () => {
  const client = fakeClient(new APIError(500, { type: "error" }, "server error", new Headers()));
  await assert.rejects(createAnthropicPlanProvider({ client }).proposePlan({ system: "S", prompt: "P" }), APIError);
});

test("no credential value ever reaches the Anthropic client, including retry feedback", async () => {
  const previous = process.env.WAYDOCS_AI_CREDENTIAL_ADMIN_PASSWORD;
  process.env.WAYDOCS_AI_CREDENTIAL_ADMIN_PASSWORD = "s3cret";
  const responses = [
    textResponse("end_turn", JSON.stringify(validPlan({ steps: [] }))),
    textResponse("end_turn", JSON.stringify(validPlan())),
  ];
  const calls = [];
  const client = {
    calls,
    beta: { messages: { async create(params) { calls.push(params); return responses.shift(); } } },
  };
  try {
    const plan = await planFromOutline(outline, baseOptions(createAnthropicPlanProvider({ client })));
    assert.equal(plan.steps.length, 3);
    assert.equal(calls.length, 2);
    assert.match(JSON.stringify(calls[1].messages), /steps/, "retry carries feedback");
    assert.ok(!JSON.stringify(calls).includes("s3cret"));
  } finally {
    if (previous === undefined) delete process.env.WAYDOCS_AI_CREDENTIAL_ADMIN_PASSWORD;
    else process.env.WAYDOCS_AI_CREDENTIAL_ADMIN_PASSWORD = previous;
  }
});

test("anthropic provider requires a non-empty narration on every step, so a missing one is retried with feedback", async () => {
  const noNarration = validPlan();
  delete noNarration.steps[1].narration;
  const blankNarration = validPlan();
  blankNarration.steps[2].narration = "   ";
  for (const bad of [noNarration, blankNarration]) {
    const client = fakeClient(textResponse("end_turn", JSON.stringify(bad)));
    const result = await createAnthropicPlanProvider({ client }).proposePlan({ system: "S", prompt: "P" });
    assert.match(result.invalid, /narration/);
  }

  const calls = [];
  const responses = [
    textResponse("end_turn", JSON.stringify(noNarration)),
    textResponse("end_turn", JSON.stringify(validPlan())),
  ];
  const client = { beta: { messages: { async create(params) { calls.push(params); return responses.shift(); } } } };
  const plan = await planFromOutline(outline, baseOptions(createAnthropicPlanProvider({ client })));
  assert.equal(calls.length, 2, "the narration-less attempt was retried");
  assert.match(JSON.stringify(calls[1].messages), /narration/, "with feedback naming the missing narration");
  assert.equal(plan.steps[1].narration, "Nhập mật khẩu.");

  const schema = JSON.stringify(calls[0].output_config.format.schema);
  assert.ok(schema.includes('"narration"'));
  const goto = calls[0].output_config.format.schema;
  assert.ok(JSON.stringify(goto).match(/"required":\[[^\]]*"narration"/), "narration is required in the JSON schema");
});

test("planner prompt says every step needs a non-empty narration", () => {
  const { system } = buildPlannerPrompt(outline, { language: "vi", stagingBaseUrl: STAGING });
  assert.match(system, /every step must have a non-empty `narration`/i);
});
