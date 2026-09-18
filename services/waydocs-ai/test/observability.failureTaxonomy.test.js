import { test } from "node:test";
import assert from "node:assert/strict";

import { GuardrailViolation } from "../src/safety/guardrails.js";
import { CredentialResolutionError } from "../src/secrets/credentialStore.js";
import {
  FAILURE_TAXONOMY,
  classifyError,
  buildFailurePatch,
} from "../src/observability/failureTaxonomy.js";

test("FAILURE_TAXONOMY lists every *Error class shipped across the package", () => {
  for (const name of [
    "GuardrailViolation",
    "CredentialResolutionError",
    "ExecutionError",
    "OutlineGenerationError",
    "TtsSynthesisError",
    "AssemblyError",
    "ApprovalError",
    "FixtureResetError",
    "ReplanTriggerError",
  ]) {
    assert.ok(name in FAILURE_TAXONOMY, `expected ${name} to be in FAILURE_TAXONOMY`);
  }
});

test("classifyError extracts class + reason from a known structured error", () => {
  const err = new GuardrailViolation("nope", { url: "http://x" });
  const classified = classifyError(err);
  assert.equal(classified.class, "GuardrailViolation");
  assert.equal(classified.known, true);
  assert.equal(classified.phase, 3);
});

test("classifyError reads .details.reason when present", () => {
  const err = new CredentialResolutionError("credential_not_found", { credentialRef: "X" });
  const classified = classifyError(err);
  assert.equal(classified.reason, "credential_not_found");
});

test("classifyError never throws on a plain Error or on null/undefined", () => {
  assert.doesNotThrow(() => classifyError(new Error("plain")));
  assert.doesNotThrow(() => classifyError(null));
  assert.doesNotThrow(() => classifyError(undefined));

  const plain = classifyError(new Error("plain"));
  assert.equal(plain.known, false);

  const nully = classifyError(null);
  assert.equal(nully.known, false);
});

test("buildFailurePatch returns an additive lastFailure patch, never a value/secret", () => {
  const err = new GuardrailViolation("refused", { url: "http://x" });
  const patch = buildFailurePatch(err);

  assert.equal(patch.lastFailure.class, "GuardrailViolation");
  assert.equal(typeof patch.lastFailure.at, "string");
  assert.ok(!("fixturesReset" in patch), "must not clobber unrelated run fields");
});
