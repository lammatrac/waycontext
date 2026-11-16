/**
 * Q-009 credential-name resolution (REQ-001, §6.2.6 credential row, §10
 * Security's credential-handling NOTE [MISSING]).
 *
 * Phase 1's `type` step schema (`services/waydocs-ai/src/tutorial/schema.js`)
 * lets a step carry `credentialRef` -- a *name*, never a literal secret --
 * mutually exclusive with `value`. This module is the other half of Q-009:
 * turning that name into an actual secret value at execution time, from a
 * secrets store, per §19.1's adopted default (env-var-backed).
 *
 * Mechanism: every credential lives in an environment variable named
 * `${CREDENTIAL_ENV_PREFIX}${credentialRef}`, mirroring the
 * `WAYDOCS_AI_RUNS_DIR` (Phase 2) / `WAYDOCS_AI_STAGING_ALLOWLIST` (Phase 3)
 * env-var-config convention already established in this package. The
 * prefix is not just a naming nicety: it's the security boundary. A
 * `credentialRef` string sourced from an AI-authored, Git-committed plan
 * can *only* ever resolve to a variable an operator deliberately created
 * under this prefix -- it can never read an arbitrary unrelated
 * environment variable (PATH, AWS_SECRET_ACCESS_KEY, etc.), because those
 * don't carry the prefix and nothing here reads `process.env` unscoped.
 *
 * No-logging guarantee: nothing in this module calls console.log (or any
 * other console method), or writes a resolved value anywhere. Thrown
 * errors carry only *names*
 * (`credentialRef`, the derived `envVarName`) in `.details` -- both
 * already non-secret (the ref is committed in tutorial-plan.json; the env
 * var name is a deterministic function of it) -- never the resolved
 * value. There is no export that enumerates or dumps the store's
 * contents; only look-up-by-name (`resolveCredential`) and an existence
 * check (`assertCredentialsResolvable`) are exposed. `redactSecret` is a
 * defense-in-depth helper for callers (Phase 6 step-execution logging,
 * Phase 7 narration/LLM-prompt assembly) to scrub a known resolved value
 * out of arbitrary text before it's logged, persisted in a run record, or
 * sent to a model -- but *calling* it at the right place is those
 * callers' responsibility; this module can't enforce that across process
 * boundaries.
 */

export class CredentialResolutionError extends Error {
  constructor(reason, details = {}) {
    super(reason);
    this.name = "CredentialResolutionError";
    this.details = { reason, ...details };
  }
}

export const CREDENTIAL_ENV_PREFIX = "WAYDOCS_AI_CREDENTIAL_";

const VALID_REF_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/** Whether `ref` is a well-formed credential-ref name (uppercase snake-case identifier). */
export function isValidCredentialRef(ref) {
  return typeof ref === "string" && VALID_REF_PATTERN.test(ref);
}

/** Derives the namespaced env var name for `credentialRef`. Throws on an invalid ref shape. */
export function credentialEnvVarName(credentialRef) {
  if (!isValidCredentialRef(credentialRef)) {
    throw new CredentialResolutionError("invalid_credential_ref", {
      credentialRef,
      hint: "credentialRef must match ^[A-Z][A-Z0-9_]*$ (e.g. TEST_ACCOUNT_PASSWORD)",
    });
  }
  return `${CREDENTIAL_ENV_PREFIX}${credentialRef}`;
}

/**
 * Builds a credential store backed by `env` (defaults to `process.env`).
 * `.get(credentialRef)` returns the raw string or `undefined` -- no
 * validation/error-throwing here, that's `resolveCredential`'s job, so
 * this stays swappable for a different backend (e.g. a real secrets
 * manager) later without changing that call shape.
 */
export function createEnvCredentialStore(env = process.env) {
  return {
    get(credentialRef) {
      return env[credentialEnvVarName(credentialRef)];
    },
  };
}

const defaultStore = createEnvCredentialStore();

/**
 * Resolves `credentialRef` to its secret value. Throws
 * `CredentialResolutionError` (reason `invalid_credential_ref` or
 * `credential_not_found`) instead of ever returning an empty/undefined
 * value silently -- callers (Phase 6) should let this throw rather than
 * fall back to a literal.
 */
export function resolveCredential(credentialRef, { store = defaultStore } = {}) {
  const envVarName = credentialEnvVarName(credentialRef); // validates ref shape first

  const value = store.get(credentialRef);
  if (value === undefined || value === null || value === "") {
    throw new CredentialResolutionError("credential_not_found", { credentialRef, envVarName });
  }
  return value;
}

/**
 * Whether `step` is a credential-derived `type` step -- convenience for
 * Phase 6 (must call `resolveCredential` for these) and Phase 8 (must
 * know which steps/keystrokes to mask), mirroring
 * `safety/guardrails.js`'s `isDestructiveStep` convention. Equivalent to
 * `step.action === "type" && typeof step.credentialRef === "string"`, but
 * named so later phases don't have to reconstruct this check themselves.
 */
export function isCredentialStep(step) {
  return Boolean(step) && step.action === "type" && typeof step.credentialRef === "string";
}

/**
 * Fail-fast precondition: every `credentialRef` referenced anywhere in
 * `plan.steps` resolves via `store`. Intended for Phase 6 to call once at
 * run start (same pattern as `safety/guardrails.js`'s
 * `assertRunGuardrails`), so a run doesn't drive a browser partway through
 * a destructive plan before discovering a credential is missing. Throws
 * listing the missing ref *names* only -- never a value, since a missing
 * credential has no value to leak.
 */
export function assertCredentialsResolvable(plan, { store = defaultStore } = {}) {
  const steps = (plan && plan.steps) || [];
  const missing = [];

  for (const step of steps) {
    if (!isCredentialStep(step)) continue;
    try {
      resolveCredential(step.credentialRef, { store });
    } catch (err) {
      if (err instanceof CredentialResolutionError) {
        missing.push(step.credentialRef);
      } else {
        throw err;
      }
    }
  }

  if (missing.length > 0) {
    throw new CredentialResolutionError("credentials_unresolvable", { missing });
  }
}

/**
 * Replaces every occurrence of `secretValue` in `text` with a placeholder.
 * Defense-in-depth for callers scrubbing a resolved credential out of
 * step-execution logs, error messages, or narration/LLM-prompt text
 * before it's persisted or sent anywhere. No-op when `secretValue` is
 * empty/undefined (nothing to redact).
 */
export function redactSecret(text, secretValue) {
  if (!secretValue) return text;
  return text.split(secretValue).join("[REDACTED]");
}
