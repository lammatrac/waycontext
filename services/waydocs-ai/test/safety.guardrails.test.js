import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isStagingUrl,
  assertStagingTarget,
  loadStagingAllowlist,
  isDestructiveStep,
  assertFixturesReset,
  assertStepPermitted,
  assertRunGuardrails,
  GuardrailViolation,
} from "../src/safety/guardrails.js";

const PLAN = {
  title: "Deleting a property",
  language: "en",
  steps: [
    { action: "goto", url: "https://staging.example.com/wp-admin/" },
    { action: "click", target: "Properties" },
    { action: "click", target: "Delete property" },
  ],
};

test("isStagingUrl returns true for a hostname that exactly matches an allowlist entry", () => {
  assert.equal(isStagingUrl("https://staging.example.com/wp-admin/", ["staging.example.com"]), true);
});

test("isStagingUrl returns false for a hostname not on the allowlist", () => {
  assert.equal(isStagingUrl("https://example.com/wp-admin/", ["staging.example.com"]), false);
});

test("isStagingUrl returns false when the allowlist is empty (fails closed)", () => {
  assert.equal(isStagingUrl("https://staging.example.com/", []), false);
});

test("isStagingUrl supports a *.suffix wildcard entry", () => {
  assert.equal(isStagingUrl("https://alpha.staging.example.com/", ["*.staging.example.com"]), true);
  assert.equal(isStagingUrl("https://example.com/", ["*.staging.example.com"]), false);
});

test("isStagingUrl returns false for an unparseable URL", () => {
  assert.equal(isStagingUrl("not a url", ["staging.example.com"]), false);
});

test("assertStagingTarget does not throw for an allowlisted URL", () => {
  assert.doesNotThrow(() => assertStagingTarget("https://staging.example.com/", ["staging.example.com"]));
});

test("assertStagingTarget throws a GuardrailViolation for a non-staging URL (AC-007)", () => {
  assert.throws(
    () => assertStagingTarget("https://example.com/wp-admin/", ["staging.example.com"]),
    GuardrailViolation,
  );
});

test("loadStagingAllowlist prefers an explicit options.allowlist array", () => {
  assert.deepEqual(loadStagingAllowlist({ allowlist: ["a.example.com", "b.example.com"] }), [
    "a.example.com",
    "b.example.com",
  ]);
});

test("loadStagingAllowlist falls back to the WAYDOCS_AI_STAGING_ALLOWLIST env var, comma-separated", () => {
  const prev = process.env.WAYDOCS_AI_STAGING_ALLOWLIST;
  process.env.WAYDOCS_AI_STAGING_ALLOWLIST = "staging.example.com, *.staging.example.com";
  try {
    assert.deepEqual(loadStagingAllowlist(), ["staging.example.com", "*.staging.example.com"]);
  } finally {
    if (prev === undefined) delete process.env.WAYDOCS_AI_STAGING_ALLOWLIST;
    else process.env.WAYDOCS_AI_STAGING_ALLOWLIST = prev;
  }
});

test("loadStagingAllowlist returns an empty array when nothing is configured", () => {
  const prev = process.env.WAYDOCS_AI_STAGING_ALLOWLIST;
  delete process.env.WAYDOCS_AI_STAGING_ALLOWLIST;
  try {
    assert.deepEqual(loadStagingAllowlist(), []);
  } finally {
    if (prev !== undefined) process.env.WAYDOCS_AI_STAGING_ALLOWLIST = prev;
  }
});

test("isDestructiveStep flags a click on a Delete target (EDGE-002's \"Delete property\")", () => {
  assert.equal(isDestructiveStep({ action: "click", target: "Delete property" }), true);
});

test("isDestructiveStep flags a click on a Publish target (REQ-015 example)", () => {
  assert.equal(isDestructiveStep({ action: "click", target: "Publish" }), true);
});

test("isDestructiveStep flags a checkout/payment-shaped target", () => {
  assert.equal(isDestructiveStep({ action: "click", target: "Complete purchase" }), true);
});

test("isDestructiveStep does not flag an ordinary navigation or type step", () => {
  assert.equal(isDestructiveStep({ action: "goto", url: "https://staging.example.com/" }), false);
  assert.equal(isDestructiveStep({ action: "type", target: "Title", value: "My first post" }), false);
});

test("isDestructiveStep does not flag an ordinary click (e.g. \"Add title\")", () => {
  assert.equal(isDestructiveStep({ action: "click", target: "Add title" }), false);
});

test("assertFixturesReset does not throw when run.fixturesReset is true", () => {
  assert.doesNotThrow(() => assertFixturesReset({ id: "r1", fixturesReset: true }));
});

test("assertFixturesReset throws a GuardrailViolation when fixturesReset is missing (Q-008)", () => {
  assert.throws(() => assertFixturesReset({ id: "r1" }), GuardrailViolation);
});

test("assertFixturesReset throws a GuardrailViolation when fixturesReset is explicitly false", () => {
  assert.throws(() => assertFixturesReset({ id: "r1", fixturesReset: false }), GuardrailViolation);
});

test("assertStepPermitted does not throw for a non-destructive step regardless of approval", () => {
  assert.doesNotThrow(() => assertStepPermitted({ action: "click", target: "Add title" }, { planApproved: false }));
});

test("assertStepPermitted does not throw for a destructive step when the plan is approved", () => {
  assert.doesNotThrow(() =>
    assertStepPermitted({ action: "click", target: "Delete property" }, { planApproved: true }),
  );
});

test("assertStepPermitted throws a GuardrailViolation for a destructive step when the plan is not approved (Q-003, EDGE-002)", () => {
  assert.throws(
    () => assertStepPermitted({ action: "click", target: "Delete property" }, { planApproved: false }),
    GuardrailViolation,
  );
});

test("assertRunGuardrails does not throw when all goto URLs are staging and fixtures were reset", () => {
  assert.doesNotThrow(() =>
    assertRunGuardrails({ plan: PLAN, run: { id: "r1", fixturesReset: true }, allowlist: ["staging.example.com"] }),
  );
});

test("assertRunGuardrails throws when a goto step's URL is not on the staging allowlist (AC-007)", () => {
  const badPlan = { ...PLAN, steps: [{ action: "goto", url: "https://example.com/wp-admin/" }, ...PLAN.steps.slice(1)] };
  assert.throws(
    () =>
      assertRunGuardrails({ plan: badPlan, run: { id: "r1", fixturesReset: true }, allowlist: ["staging.example.com"] }),
    GuardrailViolation,
  );
});

test("assertRunGuardrails throws when fixtures have not been reset (Q-008), even if the target is staging", () => {
  assert.throws(
    () => assertRunGuardrails({ plan: PLAN, run: { id: "r1" }, allowlist: ["staging.example.com"] }),
    GuardrailViolation,
  );
});
