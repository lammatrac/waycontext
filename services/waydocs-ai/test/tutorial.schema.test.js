import { test } from "node:test";
import assert from "node:assert/strict";
import { validateTutorialPlan, newTutorialPlan } from "../src/tutorial/schema.js";

const MINIMAL = {
  title: "Publishing a new post",
  language: "vi",
  steps: [
    { action: "goto", url: "https://staging.example.com/wp-admin/post-new.php" },
    { action: "click", target: "Add title" },
    { action: "type", target: "Add title", value: "My first post", narration: "Đặt tiêu đề cho bài viết" },
    { action: "click", target: "Publish" },
  ],
};

test("validateTutorialPlan accepts a minimal valid plan and fills in schemaVersion default", () => {
  const plan = validateTutorialPlan(MINIMAL);
  assert.equal(plan.title, "Publishing a new post");
  assert.equal(plan.language, "vi");
  assert.equal(plan.schemaVersion, 1);
  assert.equal(plan.steps.length, 4);
  assert.equal(plan.steps[2].narration, "Đặt tiêu đề cho bài viết");
});

test("validateTutorialPlan rejects a plan missing title", () => {
  const bad = { ...MINIMAL, title: undefined };
  assert.throws(() => validateTutorialPlan(bad));
});

test("validateTutorialPlan rejects a plan with no steps", () => {
  const bad = { ...MINIMAL, steps: [] };
  assert.throws(() => validateTutorialPlan(bad));
});

test("validateTutorialPlan rejects an unknown step action", () => {
  const bad = { ...MINIMAL, steps: [{ action: "hover", target: "Add title" }] };
  assert.throws(() => validateTutorialPlan(bad));
});

test("validateTutorialPlan rejects a goto step missing url", () => {
  const bad = { ...MINIMAL, steps: [{ action: "goto" }] };
  assert.throws(() => validateTutorialPlan(bad));
});

test("validateTutorialPlan rejects a click step missing target", () => {
  const bad = { ...MINIMAL, steps: [{ action: "click" }] };
  assert.throws(() => validateTutorialPlan(bad));
});

test("validateTutorialPlan rejects a type step with neither value nor credentialRef", () => {
  const bad = { ...MINIMAL, steps: [{ action: "type", target: "Password" }] };
  assert.throws(() => validateTutorialPlan(bad));
});

test("validateTutorialPlan rejects a type step with both value and credentialRef", () => {
  const bad = {
    ...MINIMAL,
    steps: [{ action: "type", target: "Password", value: "hunter2", credentialRef: "STAGING_ADMIN_PASSWORD" }],
  };
  assert.throws(() => validateTutorialPlan(bad));
});

test("validateTutorialPlan accepts a type step using credentialRef instead of a literal value (Q-009)", () => {
  const plan = {
    ...MINIMAL,
    steps: [
      ...MINIMAL.steps,
      { action: "type", target: "Password", credentialRef: "STAGING_ADMIN_PASSWORD", narration: "Nhập mật khẩu" },
    ],
  };
  const validated = validateTutorialPlan(plan);
  const loginStep = validated.steps.at(-1);
  assert.equal(loginStep.credentialRef, "STAGING_ADMIN_PASSWORD");
  assert.equal("value" in loginStep, false);
});

test("validateTutorialPlan rejects a step narration field that is not a string", () => {
  const bad = { ...MINIMAL, steps: [{ action: "click", target: "Publish", narration: 42 }] };
  assert.throws(() => validateTutorialPlan(bad));
});

test("validateTutorialPlan honors an explicit schemaVersion", () => {
  const plan = validateTutorialPlan({ ...MINIMAL, schemaVersion: 1 });
  assert.equal(plan.schemaVersion, 1);
});

test("newTutorialPlan produces a plan that passes validateTutorialPlan", () => {
  const plan = newTutorialPlan({
    title: "Publishing a new post",
    language: "en",
    steps: [{ action: "goto", url: "https://staging.example.com/" }],
  });
  const validated = validateTutorialPlan(plan);
  assert.equal(validated.schemaVersion, 1);
  assert.equal(validated.language, "en");
});
