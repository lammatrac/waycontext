import test from "node:test";
import assert from "node:assert/strict";

import { newTutorialPlan } from "../src/tutorial/schema.js";
import { buildNarrationScript } from "../src/narration/script.js";

test("buildNarrationScript uses a step's own narration text verbatim when present", () => {
  const plan = newTutorialPlan({
    title: "Publish a post",
    language: "vi",
    steps: [
      { action: "goto", url: "https://staging.example.com/wp-admin/", narration: "Mở trang quản trị." },
    ],
  });

  const script = buildNarrationScript(plan);

  assert.equal(script.language, "vi");
  assert.equal(script.lines.length, 1);
  assert.equal(script.lines[0].text, "Mở trang quản trị.");
  assert.equal(script.lines[0].source, "plan");
  assert.equal(script.lines[0].stepIndex, 0);
  assert.equal(script.lines[0].action, "goto");
});

test("buildNarrationScript synthesizes a fallback line per action when narration is absent", () => {
  const plan = newTutorialPlan({
    title: "Publish a post",
    language: "en",
    steps: [
      { action: "goto", url: "https://staging.example.com/wp-admin/" },
      { action: "click", target: "Publish" },
      { action: "type", target: "Title", value: "Hello world" },
    ],
  });

  const script = buildNarrationScript(plan);

  assert.equal(script.lines.length, 3);
  assert.ok(script.lines.every((line) => line.source === "synthesized"));
  assert.match(script.lines[0].text, /staging\.example\.com\/wp-admin/);
  assert.match(script.lines[1].text, /Publish/);
  assert.match(script.lines[2].text, /Title/);
});

test("buildNarrationScript never leaks a typed value or credentialRef into synthesized narration", () => {
  const plan = newTutorialPlan({
    title: "Log in",
    language: "en",
    steps: [
      { action: "type", target: "Password", credentialRef: "TEST_ACCOUNT_PASSWORD" },
    ],
  });

  const script = buildNarrationScript(plan);

  assert.doesNotMatch(script.lines[0].text, /TEST_ACCOUNT_PASSWORD/);
  assert.match(script.lines[0].text, /Password/);
});
