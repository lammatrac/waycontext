import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CredentialResolutionError,
  CREDENTIAL_ENV_PREFIX,
  isValidCredentialRef,
  credentialEnvVarName,
  createEnvCredentialStore,
  resolveCredential,
  isCredentialStep,
  assertCredentialsResolvable,
  redactSecret,
} from "../src/secrets/credentialStore.js";

// All values below are fake/dummy fixtures only -- never a real secret.
const DUMMY_REF = "TEST_ACCOUNT_PASSWORD";
const DUMMY_VALUE = "s3cr3t-dummy-not-real";

test("isValidCredentialRef accepts an uppercase snake-case identifier", () => {
  assert.equal(isValidCredentialRef("TEST_ACCOUNT_PASSWORD"), true);
  assert.equal(isValidCredentialRef("A"), true);
  assert.equal(isValidCredentialRef("A1_B2"), true);
});

test("isValidCredentialRef rejects lowercase, empty, leading-digit, and non-identifier strings", () => {
  assert.equal(isValidCredentialRef("test_account_password"), false);
  assert.equal(isValidCredentialRef(""), false);
  assert.equal(isValidCredentialRef("1ABC"), false);
  assert.equal(isValidCredentialRef("AB-CD"), false);
  assert.equal(isValidCredentialRef("AB CD"), false);
  assert.equal(isValidCredentialRef(undefined), false);
  assert.equal(isValidCredentialRef(null), false);
});

test("credentialEnvVarName prefixes a valid ref with the credential env prefix", () => {
  assert.equal(credentialEnvVarName(DUMMY_REF), `${CREDENTIAL_ENV_PREFIX}${DUMMY_REF}`);
});

test("credentialEnvVarName throws CredentialResolutionError on an invalid ref shape", () => {
  assert.throws(
    () => credentialEnvVarName("not valid"),
    (err) => {
      assert.ok(err instanceof CredentialResolutionError);
      assert.equal(err.details.reason, "invalid_credential_ref");
      return true;
    },
  );
});

test("resolveCredential resolves a value from an injected fake env store", () => {
  const store = createEnvCredentialStore({ [`${CREDENTIAL_ENV_PREFIX}${DUMMY_REF}`]: DUMMY_VALUE });
  assert.equal(resolveCredential(DUMMY_REF, { store }), DUMMY_VALUE);
});

test("resolveCredential throws credential_not_found when the env var is unset", () => {
  const store = createEnvCredentialStore({});
  assert.throws(
    () => resolveCredential(DUMMY_REF, { store }),
    (err) => {
      assert.ok(err instanceof CredentialResolutionError);
      assert.equal(err.details.reason, "credential_not_found");
      assert.equal(err.details.credentialRef, DUMMY_REF);
      assert.equal(err.details.envVarName, `${CREDENTIAL_ENV_PREFIX}${DUMMY_REF}`);
      return true;
    },
  );
});

test("resolveCredential throws credential_not_found when the env var is set but empty", () => {
  const store = createEnvCredentialStore({ [`${CREDENTIAL_ENV_PREFIX}${DUMMY_REF}`]: "" });
  assert.throws(() => resolveCredential(DUMMY_REF, { store }), CredentialResolutionError);
});

test("resolveCredential throws invalid_credential_ref for a malformed ref, without touching the store", () => {
  let getCalled = false;
  const store = { get: () => { getCalled = true; return DUMMY_VALUE; } };
  assert.throws(
    () => resolveCredential("not valid", { store }),
    (err) => {
      assert.ok(err instanceof CredentialResolutionError);
      assert.equal(err.details.reason, "invalid_credential_ref");
      return true;
    },
  );
  assert.equal(getCalled, false);
});

test("resolveCredential's thrown errors never expose the dummy secret value", () => {
  const store = createEnvCredentialStore({});
  try {
    resolveCredential(DUMMY_REF, { store });
    assert.fail("expected resolveCredential to throw");
  } catch (err) {
    const serialized = JSON.stringify(err.details) + err.message;
    assert.equal(serialized.includes(DUMMY_VALUE), false);
  }
});

test("resolveCredential defaults to reading from process.env when no store is given", () => {
  const envVarName = `${CREDENTIAL_ENV_PREFIX}${DUMMY_REF}`;
  process.env[envVarName] = DUMMY_VALUE;
  try {
    assert.equal(resolveCredential(DUMMY_REF), DUMMY_VALUE);
  } finally {
    delete process.env[envVarName];
  }
});

test("isCredentialStep is true for a type step with credentialRef set", () => {
  assert.equal(
    isCredentialStep({ action: "type", target: "Password", credentialRef: DUMMY_REF }),
    true,
  );
});

test("isCredentialStep is false for a type step with a literal value", () => {
  assert.equal(isCredentialStep({ action: "type", target: "Title", value: "Hello" }), false);
});

test("isCredentialStep is false for goto/click steps", () => {
  assert.equal(isCredentialStep({ action: "goto", url: "https://staging.example.com" }), false);
  assert.equal(isCredentialStep({ action: "click", target: "Publish" }), false);
});

test("assertCredentialsResolvable passes when every credentialRef in the plan resolves", () => {
  const store = createEnvCredentialStore({ [`${CREDENTIAL_ENV_PREFIX}${DUMMY_REF}`]: DUMMY_VALUE });
  const plan = {
    steps: [
      { action: "goto", url: "https://staging.example.com" },
      { action: "type", target: "Password", credentialRef: DUMMY_REF },
    ],
  };
  assert.doesNotThrow(() => assertCredentialsResolvable(plan, { store }));
});

test("assertCredentialsResolvable passes trivially on a plan with no credentialRef steps", () => {
  const store = createEnvCredentialStore({});
  const plan = { steps: [{ action: "click", target: "Publish" }] };
  assert.doesNotThrow(() => assertCredentialsResolvable(plan, { store }));
});

test("assertCredentialsResolvable throws listing missing ref names, never values", () => {
  const store = createEnvCredentialStore({});
  const plan = {
    steps: [
      { action: "type", target: "Username", credentialRef: "TEST_ACCOUNT_USERNAME" },
      { action: "type", target: "Password", credentialRef: DUMMY_REF },
    ],
  };
  assert.throws(
    () => assertCredentialsResolvable(plan, { store }),
    (err) => {
      assert.ok(err instanceof CredentialResolutionError);
      assert.equal(err.details.reason, "credentials_unresolvable");
      assert.deepEqual(err.details.missing.sort(), ["TEST_ACCOUNT_USERNAME", DUMMY_REF].sort());
      const serialized = JSON.stringify(err.details) + err.message;
      assert.equal(serialized.includes(DUMMY_VALUE), false);
      return true;
    },
  );
});

test("redactSecret replaces every occurrence of the dummy secret with a placeholder", () => {
  const text = `login failed for password ${DUMMY_VALUE}, retrying with ${DUMMY_VALUE}`;
  const redacted = redactSecret(text, DUMMY_VALUE);
  assert.equal(redacted.includes(DUMMY_VALUE), false);
  assert.equal(redacted, "login failed for password [REDACTED], retrying with [REDACTED]");
});

test("redactSecret is a no-op passthrough when secretValue is empty or undefined", () => {
  assert.equal(redactSecret("hello world", ""), "hello world");
  assert.equal(redactSecret("hello world", undefined), "hello world");
});
